/* global Evidence, FieldCases */
// Corrections are local edits. The v1 exchange always retains the first submission.
const Repair = (() => {
  function check(packet, correction) {
    const original = Evidence.check(packet);
    if (!original.review) throw new Error('Complete the counselor review before checking corrections.');

    const prototype = correction && Object.getPrototypeOf(correction);
    if (!correction || typeof correction !== 'object' || Array.isArray(correction) ||
        (prototype && Object.getPrototypeOf(prototype) !== null) ||
        Reflect.ownKeys(correction).length !== 2 ||
        !['choices', 'payable'].every(key => {
          const field = Object.getOwnPropertyDescriptor(correction, key);
          return field?.enumerable && Object.hasOwn(field, 'value');
        })) {
      throw new Error('Provide only the revised invoice decisions and payment amount.');
    }

    // Reuse the exchange validator for exact case-specific rows, codes and whole cents.
    const { first: revised } = Evidence.check({
      ...original,
      first: { ...original.first, choices: correction.choices, payable: correction.payable },
    });
    const batch = FieldCases.list.find(item => item.id === original.caseId);
    const { rows, payable } = FieldCases.audit(batch);
    const changed = [];
    const remaining = [];
    for (const { id, reason } of rows) {
      if (revised.choices[id] !== original.first.choices[id]) changed.push(id);
      if (revised.choices[id] !== reason) remaining.push(id);
    }
    const amountCorrect = revised.payable === payable;
    return {
      ready: amountCorrect && remaining.length === 0,
      changed, remaining, amountCorrect, matched: rows.length - remaining.length,
    };
  }
  return { check };
})();
