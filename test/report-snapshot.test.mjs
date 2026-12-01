import assert from 'node:assert/strict';
import { test } from 'node:test';

import { closeDatabase, openDatabase } from '../src/db/index.mjs';
import { withReadSnapshot } from '../src/report/snapshot.mjs';
import { makeTempHome } from './helpers.mjs';

test('D139 report reads share one transaction and always close it', () => {
  const { dbPath, cleanup } = makeTempHome();
  const db = openDatabase(dbPath);
  try {
    const value = withReadSnapshot(db, () => {
      assert.equal(db.isTransaction, true);
      return withReadSnapshot(db, () => {
        assert.equal(db.isTransaction, true, 'nested reports join the outer snapshot');
        return 7;
      });
    });
    assert.equal(value, 7);
    assert.equal(db.isTransaction, false);

    assert.throws(() => withReadSnapshot(db, () => { throw new Error('read failed'); }), /read failed/);
    assert.equal(db.isTransaction, false, 'a failed report must not leave a transaction open');
  } finally {
    closeDatabase(db);
    cleanup();
  }
});
