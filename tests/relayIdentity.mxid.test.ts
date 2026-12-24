import { describe, expect, it } from 'vitest';
import { isRelayIdentityMxid as isRelayFromEntry, isSubjectMxid } from '../src/index.js';
import { isRelayIdentityMxid, matrixMxidFor, relayMxidFor } from '../src/backend/index.js';

const SERVER = 'chat.example.org';
const pub = { serverName: SERVER };
const keyed = { serverName: SERVER, idDerivation: 'keyed' as const, idKey: 'test-key-A-0123456789abcdef0123456789' };
const webIds = Array.from({ length: 300 }, (_, i) => `https://p${i}.example.org/profile/card#me`);

describe('relay identity derivation', () => {
  it('has the shape @p_r_<26 base32>:<server>, is stable, and canonicalizes like the main id', async () => {
    const ra = await relayMxidFor('https://alice.example.org/profile/', pub);
    expect(ra).toMatch(/^@p_r_[a-z2-7]{26}:chat\.example\.org$/);
    expect(await relayMxidFor('https://alice.example.org/profile', pub)).toBe(ra);
    expect(await relayMxidFor(' https://alice.example.org/profile/// ', pub)).toBe(ra);
  });

  it('is exported from the isomorphic entry too', () => {
    expect(isRelayFromEntry).toBe(isRelayIdentityMxid);
  });

  for (const [mode, config] of [['public', pub], ['keyed', keyed]] as const) {
    it(`${mode}: main ids are never relay identities and relay identities never main ids`, async () => {
      for (const webId of webIds) {
        const [main, relay] = await Promise.all([matrixMxidFor(webId, config), relayMxidFor(webId, config)]);
        expect(isSubjectMxid(main, SERVER)).toBe(true); // control
        expect(isRelayIdentityMxid(relay, SERVER)).toBe(true); // control
        expect(isRelayIdentityMxid(main, SERVER)).toBe(false);
        expect(isSubjectMxid(relay, SERVER)).toBe(false);
        expect(relay.slice(5, 31)).not.toBe(main.slice(3, 29)); // domain-separated digest
      }
    });
  }

  it('keyed and public relay identities differ; keys differ', async () => {
    const other = { ...keyed, idKey: 'test-key-B-0123456789abcdef0123456789' };
    const ids = await Promise.all([relayMxidFor(webIds[0]!, pub), relayMxidFor(webIds[0]!, keyed), relayMxidFor(webIds[0]!, other)]);
    expect(new Set(ids).size).toBe(3);
  });

  it('keyed mode without a key throws, as the main derivation does', async () => {
    await expect(relayMxidFor(webIds[0]!, { serverName: SERVER, idDerivation: 'keyed', idKey: 'short' })).rejects.toThrow(/too short/);
  });

  it('refuses a non-WebID', async () => {
    await expect(relayMxidFor('mailto:a@b', pub)).rejects.toThrow();
  });
});

describe('isRelayIdentityMxid', () => {
  const ra = '@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org';
  it('control: accepts the exact shape on the server', () => {
    expect(isRelayIdentityMxid(ra, SERVER)).toBe(true);
  });
  const lookalikes: [string, string][] = [
    ['another server', '@p_r_abcdefghijklmnopqrstuvwxyz:evil.example.org'],
    ['a server suffix', '@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org.evil'],
    ['a dot wildcard', '@p_r_abcdefghijklmnopqrstuvwxyz:chatXexample.org'],
    ['a main id', '@p_abcdefghijklmnopqrstuvwxyz:chat.example.org'],
    ['25 chars', '@p_r_abcdefghijklmnopqrstuvwxy:chat.example.org'],
    ['27 chars', '@p_r_abcdefghijklmnopqrstuvwxyza:chat.example.org'],
    ['uppercase', '@p_r_ABCDEFGHIJKLMNOPQRSTUVWXYZ:chat.example.org'],
    ['not base32', '@p_r_abcdefghijklmnopqrstuvwx01:chat.example.org'],
    ['no sigil', 'p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org'],
    ['the bot', '@relay:chat.example.org'],
    ['trailing newline', '@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org\n'],
  ];
  for (const [name, mxid] of lookalikes) {
    it(`refuses ${name}`, () => {
      expect(isRelayIdentityMxid(mxid, SERVER)).toBe(false);
    });
  }
  it('refuses non-strings and an empty server', () => {
    expect(isRelayIdentityMxid(undefined, SERVER)).toBe(false);
    expect(isRelayIdentityMxid(ra, '')).toBe(false);
  });
  it('a server name with regex characters is matched literally', () => {
    expect(isRelayIdentityMxid('@p_r_abcdefghijklmnopqrstuvwxyz:localhost:8448', 'localhost:8448')).toBe(true);
    expect(isRelayIdentityMxid('@p_r_abcdefghijklmnopqrstuvwxyz:a', 'a|b')).toBe(false);
    expect(isSubjectMxid('@p_abcdefghijklmnopqrstuvwxyz:a', 'a|b')).toBe(false);
    expect(isSubjectMxid('@p_abcdefghijklmnopqrstuvwxyz:[::1]:8448', '[::1]:8448')).toBe(true);
  });

  it('rejects bare scheme WebIDs, control chars, and whitespace in serverName', async () => {
    await expect(relayMxidFor('http://', pub)).rejects.toThrow();
    await expect(relayMxidFor('https:///', pub)).rejects.toThrow();
    await expect(relayMxidFor('https://alice.example.org/me\n', pub)).rejects.toThrow();
    await expect(relayMxidFor('https://alice.example.org/me', { serverName: 'chat.example.org\n' })).rejects.toThrow();
    expect(isRelayIdentityMxid('@p_r_abcdefghijklmnopqrstuvwxyz:chat.example.org\n', 'chat.example.org\n')).toBe(false);
    const { bridgeTarget } = await import('../src/backend/bridge.js');
    for (const bad of ['chat/evil', 'chat?x', 'chat#x', 'chat@x', 'chat\\x', ':8448']) {
      await expect(relayMxidFor('https://alice.example.org/me', { serverName: bad })).rejects.toThrow(/serverName/);
      await expect(bridgeTarget('https://alice.example.org/me', { serverName: bad }, (m) => new Error(m))).rejects.toThrow(/serverName/);
    }
  });
});
