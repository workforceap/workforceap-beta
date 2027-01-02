/* global Evidence, FieldCases */
// The facilitator chooses one person's files. Case order is fixed, not a claim about identity or elapsed time.
const Comparison = (() => {
  function summarize(packets) {
    if (!Array.isArray(packets) || packets.length > FieldCases.list.length) {
      throw new Error('Choose at most one file per case.');
    }
    const selected = new Map();
    for (const packet of packets) {
      const { caseId, first, review } = Evidence.check(packet);
      if (selected.has(caseId)) throw new Error('Choose only one file for each case.');
      selected.set(caseId, { first, reviewed: review !== null });
    }

    const rows = [];
    for (const batch of FieldCases.list) {
      const entry = selected.get(batch.id);
      if (!entry) continue;
      const { first, reviewed } = entry;
      const audit = FieldCases.audit(batch);
      let matched = 0, unsafe = 0, unnecessary = 0, wrongReason = 0;
      for (const { id, reason } of audit.rows) {
        const choice = first.choices[id];
        if (choice === reason) matched++;
        else if (choice === 'pay') unsafe++;
        else if (reason === 'pay') unnecessary++;
        else wrongReason++;
      }
      rows.push({
        caseId: batch.id, matched, total: audit.rows.length, amountCorrect: first.payable === audit.payable,
        unsafe, unnecessary, wrongReason, hints: first.hints, help: first.help, reviewed,
      });
    }

    const independent = rows.find(row => row.caseId === 'independent');
    const followUp = rows.find(row => row.caseId === 'follow-up');
    if (!independent || !followUp) {
      return { rows, delta: null, reason: 'Select both the independent check and the follow-up to compare decisions.' };
    }
    if (independent.help || independent.hints || followUp.help || followUp.hints) {
      return { rows, delta: null, reason: 'Comparison withheld because help was reported on at least one check.' };
    }
    return { rows, delta: followUp.matched - independent.matched, reason: null };
  }
  return { summarize };
})();
