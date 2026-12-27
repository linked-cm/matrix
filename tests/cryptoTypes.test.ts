import { describe, expect, it } from 'vitest';
import type { CryptoApi, CryptoCallbacks } from 'matrix-js-sdk/lib/crypto-api/index.js';
import type { MatrixCryptoApi, MatrixCryptoCallbacks } from '../src/client.js';

// The package's crypto types are its own structural types, so its published
// type files never import matrix-js-sdk. This file is type-checked by
// `npm run typecheck`: the SDK's real objects must fit them, or it fails to
// compile.

const sdkCryptoFits = (crypto: CryptoApi): MatrixCryptoApi => crypto;
const sdkCallbacksFit = (callbacks: CryptoCallbacks): MatrixCryptoCallbacks => callbacks;

describe('crypto types', () => {
  it("the SDK's CryptoApi and CryptoCallbacks fit the package's types", () => {
    expect(typeof sdkCryptoFits).toBe('function');
    expect(typeof sdkCallbacksFit).toBe('function');
  });
});
