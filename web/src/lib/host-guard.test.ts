import { describe, it, expect } from 'vitest';
import { isFromAnotherSite, isLoopbackHost, isTopLevelNavigation } from './host-guard';

describe('isLoopbackHost', () => {
  it.each([
    'localhost:3141',
    'localhost',
    '127.0.0.1:3141',
    '127.0.0.1',
    '[::1]:3141',
    '[::1]',
    'LOCALHOST:3141',
    'Localhost:3142',
  ])('accepts the loopback Host header %s', (host) => {
    expect(isLoopbackHost(host)).toBe(true);
  });

  it.each([
    // A DNS-rebound page: the browser connects to 127.0.0.1 but still sends the attacker's name.
    'evil.example:3141',
    'evil.example',
    // Another device on the network, addressing the laptop by its LAN address.
    '192.168.1.10:3141',
    '0.0.0.0:3141',
    // Names built to contain or resemble a loopback name.
    'localhost.evil.example',
    'localhost.evil.example:3141',
    '127.0.0.1.evil.example',
    'evil.example.localhost',
    'notlocalhost:3141',
    'localhost@evil.example',
    'localhost:3141@evil.example',
    'localhost:3141, evil.example',
    // IPv6 without brackets is not a valid Host header.
    '::1',
    // Not a port.
    'localhost:',
    'localhost:abc',
    'localhost:314159',
    ' localhost:3141',
    'localhost:3141 ',
    '',
  ])('rejects the Host header %j', (host) => {
    expect(isLoopbackHost(host)).toBe(false);
  });

  it('rejects a request that carries no Host header at all', () => {
    expect(isLoopbackHost(null)).toBe(false);
  });
});

describe('isFromAnotherSite', () => {
  it.each(['cross-site', 'same-site'])('says yes for sec-fetch-site: %s', (site) => {
    expect(isFromAnotherSite(site)).toBe(true);
  });

  it.each(['same-origin', 'none'])('says no for sec-fetch-site: %s', (site) => {
    expect(isFromAnotherSite(site)).toBe(false);
  });

  it('says no when the client sent no fetch metadata (not a browser)', () => {
    expect(isFromAnotherSite(null)).toBe(false);
  });

  it('says yes for a value it does not know, so a new browser value fails closed', () => {
    expect(isFromAnotherSite('something-new')).toBe(true);
  });
});

describe('isTopLevelNavigation', () => {
  it('says yes for a GET navigation of the top-level document', () => {
    expect(isTopLevelNavigation('GET', 'navigate', 'document')).toBe(true);
  });

  it.each([
    // A form on another site posting here.
    ['POST', 'navigate', 'document'],
    // The app loaded inside someone else's frame.
    ['GET', 'navigate', 'iframe'],
    ['GET', 'navigate', 'embed'],
    // A fetch(), an <img> or a <script> on someone else's page.
    ['GET', 'cors', 'empty'],
    ['GET', 'no-cors', 'image'],
    ['GET', 'no-cors', 'document'],
    // Nothing said: not known to be a navigation.
    ['GET', 'navigate', null],
    ['GET', null, 'document'],
    ['GET', null, null],
  ])('says no for %s with mode %s and destination %s', (method, mode, destination) => {
    expect(isTopLevelNavigation(method, mode, destination)).toBe(false);
  });
});
