/* global FieldCases */
// A local work sample is editable. Derive arithmetic from the bundled source case,
// never from a saved score. Render all imported writing as text, not HTML.
const Evidence = (() => {
  const rubric = [
    {
      title: 'Show the calculation',
      levels: [
        'Gives a decision without a checkable figure.',
        'Gives a total or names an exception, but leaves a gap in the calculation.',
        'Connects a specific invoice to the release and hold totals with checkable arithmetic.',
      ],
    },
    {
      title: 'Respond to uncertainty',
      levels: [
        'Treats an assumption as a fact or ignores the manager’s update.',
        'Names an uncertainty but leaves the next check unclear.',
        'Distinguishes the update from verified evidence and names the document needed to resolve it.',
      ],
    },
    {
      title: 'Propose a next action',
      levels: [
        'Leaves the team without a decision.',
        'Suggests a check or payment but omits an owner or timing.',
        'States what can proceed, what to hold, who will verify it and when to report back.',
      ],
    },
  ];

  // Accept ordinary objects across windows, but read only the expected own data fields.
  function dataField(value, key) {
    const field = Object.getOwnPropertyDescriptor(value, key);
    return field?.enumerable && Object.hasOwn(field, 'value');
  }

  function fields(value, keys, label) {
    const proto = value && Object.getPrototypeOf(value);
    if (!value || typeof value !== 'object' || Array.isArray(value) ||
        (proto && Object.getPrototypeOf(proto) !== null) ||
        Reflect.ownKeys(value).length !== keys.length || !keys.every(key => dataField(value, key))) {
      throw new Error('Unexpected or missing fields in ' + label + '. Choose a complete analyst file.');
    }
  }

  function writing(value, max, label) {
    if (typeof value !== 'string' || !value.trim() || value.length > max || value.includes('\0')) {
      throw new Error('Enter ' + label + ' using 1 to ' + max + ' characters.');
    }
    return value.trim();
  }

  function checkReview(review) {
    if (review === null) return null;
    fields(review, ['ratings', 'feedback'], 'the review');
    const { ratings, feedback } = review;
    if (!Array.isArray(ratings) || ratings.length !== 3 || Reflect.ownKeys(ratings).length !== 4 ||
        ![0, 1, 2].every(i => dataField(ratings, i) && [0, 1, 2].includes(ratings[i]))) {
      throw new Error('Choose a rating from 0 to 2 for each of the three criteria.');
    }
    return { ratings: [ratings[0], ratings[1], ratings[2]], feedback: writing(feedback, 900, 'review feedback') };
  }

  function check(packet) {
    fields(packet, ['v', 'caseId', 'first', 'memo', 'reply', 'review', 'revision'], 'the work sample');
    if (packet.v !== 1) throw new Error('This work sample uses an unsupported version.');
    const { caseId, first } = packet;
    const source = FieldCases.list.find(item => item.id === caseId);
    if (!source) throw new Error('Choose a work sample for one of the included reports.');
    fields(first, ['choices', 'payable', 'hints', 'help'], 'the first attempt');
    const ids = source.invoices.map(row => row.id);
    fields(first.choices, ids, 'the invoice decisions');
    const choices = {};
    for (const id of ids) {
      const choice = first.choices[id];
      if (typeof choice !== 'string' || !Object.hasOwn(FieldCases.reasons, choice)) {
        throw new Error('Choose a valid decision for each invoice.');
      }
      choices[id] = choice;
    }
    const { payable, hints, help } = first;
    if (!Number.isSafeInteger(payable) || payable < 0) {
      throw new Error('Use a nonnegative payment amount in whole cents.');
    }
    if (!Number.isInteger(hints) || hints < 0 || hints > 3 || (caseId !== 'guided' && hints !== 0)) {
      throw new Error('Only guided practice allows hints, up to three.');
    }
    if (typeof help !== 'boolean') throw new Error('Indicate whether outside help was used.');
    const review = checkReview(packet.review);
    if (packet.revision !== null && !review) throw new Error('A revision needs a counselor review first.');
    return {
      v: 1, caseId,
      first: { choices, payable, hints, help },
      memo: writing(packet.memo, 600, 'a memo'),
      reply: writing(packet.reply, 600, 'a reply'),
      review,
      revision: packet.revision === null ? null : writing(packet.revision, 900, 'a revision'),
    };
  }

  function parse(text) {
    // Bound parsing work even if the host did not check file size before reading.
    if (typeof text !== 'string' || text.length > 32768) throw new Error('Choose a small analyst JSON file.');
    let packet;
    try { packet = JSON.parse(text); }
    catch { throw new Error('Cannot read this JSON. Select an exported analyst file.'); }
    return check(packet);
  }

  function score(packet) {
    const { first, caseId } = check(packet);
    const { rows, payable, held, billed } = FieldCases.audit(FieldCases.list.find(item => item.id === caseId));
    return {
      matched: rows.filter(row => first.choices[row.id] === row.reason).length,
      total: rows.length, amountCorrect: first.payable === payable, expected: payable, held, billed,
    };
  }

  return { parse, check, score, rubric };
})();
