use axum::{
    extract::FromRequestParts,
    http::{request::Parts, HeaderMap},
};
use jsonwebtoken::{decode, decode_header, Algorithm, Validation};
use serde::Deserialize;
use uuid::Uuid;

use crate::{error::ApiError, AppState};

#[derive(Debug, Deserialize)]
struct Claims {
    sub: String,
    email: Option<String>,
    /// Supabase's id for this sign-in (kept across token refreshes).
    session_id: Option<String>,
    #[allow(dead_code)]
    exp: usize,
}

#[derive(Debug, Clone)]
pub struct AuthUser {
    pub id: Uuid,
    pub email: Option<String>,
    pub session_id: Option<String>,
}

impl FromRequestParts<AppState> for AuthUser {
    type Rejection = ApiError;

    async fn from_request_parts(
        parts: &mut Parts,
        state: &AppState,
    ) -> Result<Self, Self::Rejection> {
        let token = extract_bearer(&parts.headers).ok_or(ApiError::Unauthorized)?;

        // Decode header first to get kid + alg without verifying signature yet.
        let header = decode_header(token).map_err(|e| {
            tracing::warn!("JWT decode_header failed: {e}");
            ApiError::Unauthorized
        })?;

        // Pin the allowed algorithms to the asymmetric ones Supabase signs with.
        // The header's `alg` is attacker-controlled, so reject anything else up
        // front — in particular any symmetric (HS*) algorithm, which would enable
        // an alg-substitution attack (sign with the public key as an HMAC secret).
        // This guard is the pinning: `Validation::new(header.alg)` below then only
        // accepts that exact (now-constrained) algorithm. We deliberately don't set
        // `validation.algorithms` to the full list — jsonwebtoken rejects a list
        // that mixes key families (RSA vs EC) against an EC key with InvalidAlgorithm.
        const ALLOWED_ALGS: [Algorithm; 2] = [Algorithm::ES256, Algorithm::RS256];
        if !ALLOWED_ALGS.contains(&header.alg) {
            tracing::warn!("JWT alg {:?} not allowed", header.alg);
            return Err(ApiError::Unauthorized);
        }

        let kid = header.kid.as_deref().unwrap_or("");
        let key = state.jwt_keys.get(kid).ok_or_else(|| {
            tracing::warn!("JWT kid={kid} not found in key set");
            ApiError::Unauthorized
        })?;

        let mut validation = Validation::new(header.alg);
        validation.set_audience(&["authenticated"]);
        // Supabase sets `iss` to `<SUPABASE_URL>/auth/v1` (confirmed against a live
        // token); pin it so a token from any other issuer is rejected.
        validation.set_issuer(&[format!(
            "{}/auth/v1",
            state.supabase_url.trim_end_matches('/')
        )]);

        let data = decode::<Claims>(token, key, &validation).map_err(|e| {
            tracing::warn!("JWT validation failed: {e}");
            ApiError::Unauthorized
        })?;

        let id = Uuid::parse_str(&data.claims.sub).map_err(|_| ApiError::Unauthorized)?;
        Ok(AuthUser {
            id,
            email: data.claims.email,
            session_id: data.claims.session_id,
        })
    }
}

fn extract_bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get("Authorization")?.to_str().ok()?;
    value.strip_prefix("Bearer ")
}

#[cfg(all(test, feature = "db-tests"))]
mod tests {
    use std::{
        collections::HashMap,
        sync::{Arc, LazyLock},
    };

    use aws_lc_rs::{
        encoding::{AsDer, Pkcs8V1Der},
        rsa::{KeyPair, KeySize},
        signature::KeyPair as _,
    };
    use axum::{extract::FromRequestParts, http::Request};
    use base64::{engine::general_purpose::STANDARD, Engine};
    use jsonwebtoken::{encode, Algorithm, DecodingKey, EncodingKey, Header};
    use serde_json::json;
    use sqlx::postgres::PgPoolOptions;
    use uuid::Uuid;

    use super::AuthUser;
    use crate::{test_support, AppState};

    /// A throwaway RSA-2048 pair made for this run (no private key in the repo):
    /// (private PEM, public PKCS#1 DER). ES256 goes through every DB test
    /// (test_support).
    static RSA: LazyLock<(String, Vec<u8>)> = LazyLock::new(|| {
        let pair = KeyPair::generate(KeySize::Rsa2048).unwrap();
        let der: Pkcs8V1Der = pair.as_der().unwrap();
        let label = "PRIVATE KEY";
        let pem = format!(
            "-----BEGIN {label}-----\n{}\n-----END {label}-----\n",
            STANDARD.encode(der.as_ref())
        );
        (pem, pair.public_key().as_ref().to_vec())
    });

    fn state() -> AppState {
        // Never connects: the extractor doesn't query.
        let db = PgPoolOptions::new()
            .connect_lazy("postgres://localhost/unused")
            .unwrap();
        let mut state = test_support::test_state(db);
        let mut keys = HashMap::clone(&state.jwt_keys);
        keys.insert("rsa".into(), DecodingKey::from_rsa_der(&RSA.1));
        state.jwt_keys = Arc::new(keys);
        state
    }

    async fn accepts(state: &AppState, token: &str) -> bool {
        let (mut parts, ()) = Request::builder()
            .header("authorization", format!("Bearer {token}"))
            .body(())
            .unwrap()
            .into_parts();
        AuthUser::from_request_parts(&mut parts, state)
            .await
            .is_ok()
    }

    fn rs(alg: Algorithm, iss: &str, aud: &str, exp_in: i64) -> String {
        let mut header = Header::new(alg);
        header.kid = Some("rsa".into());
        let claims = json!({
            "sub": Uuid::new_v4().to_string(),
            "iss": iss,
            "aud": aud,
            "exp": chrono::Utc::now().timestamp() + exp_in,
        });
        let key = EncodingKey::from_rsa_pem(RSA.0.as_bytes()).unwrap();
        encode(&header, &claims, &key).unwrap()
    }

    #[tokio::test]
    async fn rs256_checks_signature_issuer_audience_and_expiry() {
        let state = state();
        let iss = format!("{}/auth/v1", state.supabase_url);
        let ok = rs(Algorithm::RS256, &iss, "authenticated", 3600);
        assert!(accepts(&state, &ok).await);
        let (body, signature) = ok.rsplit_once('.').unwrap();
        let other = if signature.starts_with('A') { "B" } else { "A" };
        let forged = format!("{body}.{other}{}", &signature[1..]);
        assert!(!accepts(&state, &forged).await);
        for bad in [
            rs(
                Algorithm::RS256,
                "https://other.example",
                "authenticated",
                3600,
            ),
            rs(Algorithm::RS256, &iss, "anon", 3600),
            rs(Algorithm::RS256, &iss, "authenticated", -3600),
            // Same key family, not an accepted algorithm.
            rs(Algorithm::RS384, &iss, "authenticated", 3600),
        ] {
            assert!(!accepts(&state, &bad).await);
        }
    }

    #[tokio::test]
    async fn es256_is_accepted_and_bound_to_its_key() {
        let state = state();
        let token = test_support::token_with_email(Uuid::new_v4(), None);
        assert!(accepts(&state, &token).await);
        // The same claims and signature under the RSA key's header are refused.
        let rs256 = rs(Algorithm::RS256, "x", "authenticated", 3600);
        let (rs_header, _) = rs256.split_once('.').unwrap();
        let (_, rest) = token.split_once('.').unwrap();
        let relabelled = format!("{rs_header}.{rest}");
        assert!(!accepts(&state, &relabelled).await);
    }
}
