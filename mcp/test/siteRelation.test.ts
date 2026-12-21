// The rule deciding whether a sign-in's new destination can be offered as a
// site to add (extension/siteRelation.js, the same file the extension runs).
import { describe, expect, it } from 'vitest'
import { SiteRelation } from '../src/extension.js'

describe('SiteRelation', () => {
  it.each([
    ['acme.slack.com', 'app.slack.com', 'same'],
    ['accounts.google.com', 'myaccount.google.com', 'same'],
    ['online.bbva.com.ar', 'www.bbva.com.ar', 'same'],
    ['login.acme.io', 'app.other.io', 'other'],
    ['a.co.uk', 'b.co.uk', 'other'],
    ['a.com.ar', 'b.com.ar', 'other'],
    ['a.com', 'b.com', 'other'],
    // Private-section suffixes that look like a country's second level.
    ['a.com.de', 'b.com.de', 'tenant'],
    ['a.co.pl', 'b.co.pl', 'tenant'],
    // A private wildcard (*.compute.amazonaws.com style).
    ['a.eu-west-1.compute.amazonaws.com', 'b.eu-west-1.compute.amazonaws.com', 'tenant'],
    // Another customer of the same shared host (Public Suffix List, or the SHARED_HOSTING floor).
    ['a.github.io', 'b.github.io', 'tenant'],
    ['x.vercel.app', 'y.vercel.app', 'tenant'],
    ['a.wordpress.com', 'b.wordpress.com', 'tenant'],
    ['a.up.railway.app', 'b.up.railway.app', 'tenant'],
    // Never a whole suffix, an address or the same host.
    ['a.github.io', 'github.io', null],
    ['a.github.io', 'www.github.io', null],
    ['acme.com', 'com', null],
    ['acme.slack.com', 'acme.slack.com', null],
    ['10.0.0.1', '10.0.0.2', null],
    ['acme.com', 'localhost', null],
    ['xn--bcher-kva.example', 'app.xn--bcher-kva.example', 'same'],
  ])('%s → %s: %s', (from, to, want) => {
    expect(SiteRelation.relation(from, to)).toBe(want)
  })
})
