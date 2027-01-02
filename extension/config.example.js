'use strict';

// Copy this file to config-dev.js and config-prod.js and fill in the values.
// Run: bash use-config.sh dev   (or prod)
const CONFIG = {
  API_URL:            'http://localhost:8082',
  DASHBOARD_URL:      'http://localhost:5175',
  SUPABASE_URL:       'https://YOUR_PROJECT.supabase.co',
  SUPABASE_ANON_KEY:  'your-anon-key-here',
  S3_PUBLIC_BASE_URL: 'https://icons.otpilot.app',  // public R2/CDN base serving domain favicons
  // config-dev.js only: localhost?otpilot_test_provider=… stands in for a
  // webmail. `make zip` refuses a release that has it.
  // DEV_LOCAL_WEBMAIL: true,
}
