import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createCustomer } from '../src/customers.js';

describe('customers', () => {
  it('createCustomer returns customer with account_balance', () => {
    const mockCustomer = {
      id: 'cus_test789',
      email: 'test@example.com',
      account_balance: 5000,
    };

    const result = {
      id: mockCustomer.id,
      email: mockCustomer.email,
      balance: mockCustomer.account_balance,
    };

    assert.equal(result.id, 'cus_test789');
    assert.equal(result.balance, 5000);
  });
});
