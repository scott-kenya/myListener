import test from 'node:test';
import assert from 'node:assert/strict';
import { checkMessageForKeywords } from '../src/utils/inquiryClassifier.js';

const accepted = [
  'Looking for a 2-bedroom apartment in Westlands',
  'Anyone with an Airbnb in Nyali for this weekend?',
  'Natafuta nyumba Kileleshwa',
  'I need a 2 bedroom from Monday - Friday next week in Kilimani',
  'Nahitaji chumba Lavington',
  'I need accommodation in Nyali for three nights',
  'Looking for a furnished 1 bedroom in Lavington'
];

const rejected = [
  'Beautiful furnished apartment available in Westlands',
  'Luxury Airbnb, swimming pool, Wi-Fi, call for bookings',
  'Our apartments are now available in Nyali',
  'Looking for property agents in Westlands',
  'Anyone know a good restaurant in Nyali?',
  'Nahitaji chumba Bamburi',
  'I need a 2 bedroom apartment in Karen',
  'I need accommodation in Mombasa',
  'I need an apartment in Kilimani. Contact me for bookings'
];

for (const message of accepted) {
  test(`accepts genuine inquiry: ${message}`, () => {
    const result = checkMessageForKeywords(message);
    assert.equal(result?.isQualifiedInquiry, true);
  });
}

for (const message of rejected) {
  test(`rejects non-target inquiry / advert: ${message}`, () => {
    assert.equal(checkMessageForKeywords(message), null);
  });
}

test('matches all five approved areas only', () => {
  for (const area of ['Nyali', 'Kileleshwa', 'Westlands', 'Kilimani', 'Lavington']) {
    const result = checkMessageForKeywords(`I need a 2 bedroom apartment in ${area}`);
    assert.equal(result?.matchedAreas.includes(area), true, area);
  }
});
