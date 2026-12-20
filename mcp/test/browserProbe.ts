// Whether a browser can be launched here, decided before the test suites are
// registered (awaited at the top of a test module). REQUIRE_BROWSER=1 (CI)
// makes a missing browser an error instead of skipped tests.
export async function browserAvailable(): Promise<boolean> {
  try {
    const { chromium } = await import('playwright-core')
    const b = await chromium.launch({ channel: 'chrome', timeout: 30_000 }).catch(() => chromium.launch({ timeout: 30_000 }))
    await b.close()
    return true
  } catch (e) {
    if (process.env.REQUIRE_BROWSER || process.env.OTPILOT_REQUIRE_TEST_BROWSER) throw e
    return false
  }
}
