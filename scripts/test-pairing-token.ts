import assert from 'node:assert/strict';

const store = new Map<string, string>();
(globalThis as Record<string, unknown>).window = {
  localStorage: {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => {
      store.set(k, v);
    },
    removeItem: (k: string) => {
      store.delete(k);
    },
  },
  setTimeout,
  clearTimeout,
};

import {
  normalizePairingToken,
  checkBridgeHealth,
  writeSavedBridgeConfig,
} from '../src/lib/desktopHands';

let passed = 0;
function test(name: string, fn: () => void | Promise<void>): Promise<void> {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passed += 1;
      console.log(`  PASS  ${name}`);
    });
}

async function main() {
  console.log('Running pairing token normalization & health consistency tests...');

  const expected = 'abcDEF_123';

  await test('plain token', () => {
    assert.equal(normalizePairingToken('abcDEF_123'), expected);
  });

  await test('double-quoted token', () => {
    assert.equal(normalizePairingToken('"abcDEF_123"'), expected);
  });

  await test('single-quoted token', () => {
    assert.equal(normalizePairingToken("'abcDEF_123'"), expected);
  });

  await test('Pairing Token prefix', () => {
    assert.equal(normalizePairingToken('Pairing Token: abcDEF_123'), expected);
    assert.equal(normalizePairingToken('pairing token = abcDEF_123'), expected);
  });

  await test('quote-wrapped Pairing Token prefix', () => {
    assert.equal(normalizePairingToken('"Pairing Token: abcDEF_123"'), expected);
    assert.equal(normalizePairingToken("'Pairing Token: abcDEF_123'"), expected);
  });

  await test('whitespace + zero-width chars + prefix + quotes', () => {
    assert.equal(
      normalizePairingToken('  \u200B\u200C\u200D\uFEFF  Pairing Token: "abcDEF_123" \r\n\t '),
      expected
    );
    assert.equal(
      normalizePairingToken(' \u200B "\uFEFF  Pairing Token:   \'  abcDEF_123  \'  "  '),
      expected
    );
  });

  await test('empty, whitespace-only, zero-width-only, and prefix-only inputs', () => {
    assert.equal(normalizePairingToken(''), '');
    assert.equal(normalizePairingToken('   \r\n\t  '), '');
    assert.equal(normalizePairingToken('\u200B\u200D\uFEFF'), '');
    assert.equal(normalizePairingToken('""'), '');
    assert.equal(normalizePairingToken("''"), '');
    assert.equal(normalizePairingToken('Pairing Token:   '), '');
    assert.equal(normalizePairingToken('"Pairing Token: "'), '');
  });

  await test('malformed inputs and valid token character preservation', () => {
    assert.equal(normalizePairingToken('"unclosed'), '"unclosed');
    assert.equal(normalizePairingToken("mismatched'"), "mismatched'");
    assert.equal(normalizePairingToken('tok-with_valid.Chars=123+456/789'), 'tok-with_valid.Chars=123+456/789');
    assert.equal(normalizePairingToken('prefix:abcDEF_123'), 'prefix:abcDEF_123');
    assert.equal(normalizePairingToken('abc"DEF_123'), 'abc"DEF_123');
  });

  await test('writeSavedBridgeConfig never persists pairing token', () => {
    store.clear();
    writeSavedBridgeConfig('http://127.0.0.1:47821', 'secret_tok_do_not_store');
    for (const [, val] of store.entries()) {
      assert.ok(!val.includes('secret_tok_do_not_store'));
    }
    assert.equal(store.size, 1);
  });

  await test('checkBridgeHealth derives tokenMode/persistentToken consistently', async () => {
    const origFetch = globalThis.fetch;
    try {
      const responses = [
        { ok: true, authorized: false, tokenMode: 'ephemeral' },
        { ok: true, authorized: false, tokenMode: 'persistent' },
        { ok: true, authorized: true, persistentToken: true },
        { ok: true, authorized: true, persistentToken: false, tokenMode: 'ephemeral' },
      ];
      let idx = 0;
      globalThis.fetch = (async () => ({
        ok: true,
        status: 200,
        json: async () => responses[idx++],
      })) as unknown as typeof fetch;

      const r1 = await checkBridgeHealth('http://127.0.0.1:47821', 'wrong');
      assert.equal(r1.tokenMode, 'ephemeral');
      assert.equal(r1.persistentToken, false);

      const r2 = await checkBridgeHealth('http://127.0.0.1:47821', 'wrong');
      assert.equal(r2.tokenMode, 'persistent');
      assert.equal(r2.persistentToken, true);

      const r3 = await checkBridgeHealth('http://127.0.0.1:47821', 'good');
      assert.equal(r3.tokenMode, 'persistent');
      assert.equal(r3.persistentToken, true);

      const r4 = await checkBridgeHealth('http://127.0.0.1:47821', 'good');
      assert.equal(r4.tokenMode, 'ephemeral');
      assert.equal(r4.persistentToken, false);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  console.log(`ALL_PAIRING_TOKEN_TESTS_PASSED (${passed}/${passed})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
