VERSION := $(shell grep '"version"' manifest.json | awk -F'"' '{print $$4}')
ZIP     := releases/otpilot-$(VERSION).zip
ZIP_DEV := releases/otpilot-$(VERSION)-dev.zip

EXTENSION_FILES := \
  manifest.json \
  popup.html popup.js theme-boot.js theme.css frame.html frame.js frameViews.js generator.js \
  dashboardUnlock.html dashboardUnlock.js \
  welcome.html welcome.js \
  background.js uiBroker.js \
  jsqr.js shadowDom.js content.js pageFrame.js forms.js frameForms.js totp.js siteMatch.js emailCodes.js email-reader.js googleAuthMigration.js \
  supabase.js cloudSync.js keys.js sharing.js vaultCollections.js vaultShares.js agents.js loginActivity.js agentsView.js providerSplit.js shareView.js teamView.js \
  vault.js sshKeys.js fileKinds.js bip39.js qrcode.js cryptoAddresses.js seedGuard.js importers.js vaultAccounts.js apiKeys.js apiKeyOffer.js vaultCrypto.js vaultKeys.js vaultLock.js vaultMigration.js vaultStore.js vaultSync.js \
  recoveryCopy.js recoveryView.js keyTransfer.js transferView.js passwordStrength.js zxcvbn.js zxcvbn.LICENSE.txt \
  publicSuffixList.js publicSuffix.js siteRelation.js \
  config.js links.js \
  icon16.png icon48.png icon128.png \
  LICENSE

.PHONY: dev prod zip zip_dev psl psl_age psl_check

dev:
	@cp config-dev.js config.js
	@echo "config.js ← config-dev.js"

prod:
	@cp config-prod.js config.js
	@echo "config.js ← config-prod.js"

zip: prod
	@node scripts/checkRelease.mjs config.js || { $(MAKE) dev; exit 1; }
	@mkdir -p releases
	@rm -f $(ZIP)
	zip $(ZIP) $(EXTENSION_FILES)
	@echo "→ $(ZIP)"
	@$(MAKE) dev

zip_dev: dev
	@mkdir -p releases
	@rm -f $(ZIP_DEV)
	zip $(ZIP_DEV) $(EXTENSION_FILES)
	@echo "→ $(ZIP_DEV)"

# The Public Suffix List (publicSuffixList.js): refresh every 3 months.
psl:
	@node scripts/updatePsl.mjs

# How old the bundled list is.
psl_age:
	@grep -o "PUBLIC_SUFFIX_UPDATED = '[0-9-]*'" publicSuffixList.js

# Whether the bundled list is behind the current one (exit 3 if so).
psl_check:
	@node scripts/updatePsl.mjs --check
