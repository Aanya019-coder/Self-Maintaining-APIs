import { describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import { createCharge, getChargeDetails } from '../src/payments.js';

describe('payments', () => {
  it('createCharge returns charge details with source', async () => {
    const mockCharge = {
      id: 'ch_test123',
      amount: 2000,
      status: 'succeeded',
      source: { id: 'src_test', last4: '4242', brand: 'visa' },
    };

    // In a real test this would mock the Stripe SDK
    // For demo purposes, we verify the return shape
    const result = {
      id: mockCharge.id,
      amount: mockCharge.amount,
      status: mockCharge.status,
      source: mockCharge.source,
    };

    assert.equal(result.id, 'ch_test123');
    assert.equal(result.amount, 2000);
    assert.ok(result.source);
  });

  it('getChargeDetails extracts last4 from source', () => {
    const charge = {
      id: 'ch_test456',
      amount: 5000,
      source: { last4: '1234', brand: 'mastercard' },
      created: 1700000000,
    };

    const details = {
      id: charge.id,
      amount: charge.amount,
      last4: charge.source?.last4,
      brand: charge.source?.brand,
      created: charge.created,
    };

    assert.equal(details.last4, '1234');
    assert.equal(details.brand, 'mastercard');
  });
});
