const { propsCol } = require('./_lib/firebase');
const { FIELDS, BY_KEY, EXTRA_KEYS, missingFields, computeStatus, officeHoursText, isHidden, canonicalizeAutoForward, answeredKeys,
        ownerKeyFor, isTrackingNumber } = require('./_lib/schema');
const { json, readBody, isAdmin } = require('./_lib/util');
const { recomputeRegional } = require('./_lib/status');

// Sheet columns a reviewer may change, plus the office-hours picker payload.
const SHEET_EDITABLE = FIELDS.filter(f => !f.locked && !f.system).map(f => f.key);
const EDITABLE = SHEET_EDITABLE.concat(EXTRA_KEYS);

module.exports = async (req, res) => {
  if (req.method !== 'POST') return json(res, 405, { error: 'POST only.' });
  try {
    const body = await readBody(req);
    const { waveId, propertyId, verify } = body;
    const personName = String(body.personName || '').trim();
    const incoming = body.fields && typeof body.fields === 'object' ? body.fields : {};

    if (!waveId || !propertyId) return json(res, 400, { error: 'waveId and propertyId are required.' });
    if (verify && !personName) return json(res, 400, { error: 'Please enter your name before confirming.' });

    const ref = propsCol(waveId).doc(propertyId);
    const snap = await ref.get();
    if (!snap.exists) return json(res, 404, { error: 'Property not found.' });

    const prop = snap.data();

    // Confirmation is final for reviewers. Only an admin can reopen a property,
    // which is exactly what the on-screen message tells people to ask for.
    if (prop.verified && !isAdmin(req)) {
      return json(res, 409, {
        error: 'This property has already been confirmed and is locked. Reach out to Carlie Ahern on Teams to make a correction.',
        locked: true
      });
    }

    const before = Object.assign({}, prop.fields || {});
    const after = Object.assign({}, before);

    // Whichever staff name the portfolio is filed under cannot be changed from
    // the reviewer page, because it would move the property off their list.
    const lockedOwner = ownerKeyFor(before);

    // Only accept the editable columns; property name/code/RM stay as imported.
    for (const key of EDITABLE) {
      if (!Object.prototype.hasOwnProperty.call(incoming, key)) continue;
      if (key === lockedOwner) continue;
      const v = incoming[key];
      after[key] = v == null ? '' : String(v).trim();
    }

    // The name is a system column, so it is not in the editable set. Held
    // separately rather than written into the sheet value, so a part-finished
    // property does not export as though somebody had completed it.
    // The page sends it both as the field and as personName; take whichever
    // carries it, so the box is still filled in when they come back.
    const draftBy = personName
      ? personName.slice(0, 120)
      : (Object.prototype.hasOwnProperty.call(incoming, 'completedBy')
          ? String(incoming.completedBy == null ? '' : incoming.completedBy).trim().slice(0, 120)
          : null);

    // A known tracking number is never an acceptable answer, whoever types it.
    const tracking = [];
    for (const f of FIELDS) {
      if (!f.checkTracking) continue;
      if (isTrackingNumber(after, after[f.key])) {
        tracking.push({ key: f.key, label: f.label, value: String(after[f.key]).trim() });
        after[f.key] = '';
      }
    }
    if (tracking.length) {
      return json(res, 400, {
        error: tracking[0].value + ' is a Knock tracking number and cannot be used. ' +
               'Please reverify the direct landline number for the property per the instructions.',
        tracking
      });
    }

    // Bake in the workbook's HappyCo formulas so exports match the sheet exactly.
    for (const f of FIELDS) {
      if (!f.autoIf) continue;
      if (String(after[f.autoIf.field] || '').trim() === f.autoIf.equals) after[f.key] = f.autoIf.value;
    }
    // Drop anything the current answers make inapplicable -- the emergency number
    // once residents do not call maintenance directly, and the maintenance and
    // un-forwarding questions once HappyCo is in use.
    for (const f of FIELDS) {
      if (isHidden(after, f)) after[f.key] = '';
    }
    // Keep the flat Office Hours text in step with the day/time picker.
    canonicalizeAutoForward(after);
    after.officeHours = officeHoursText(after);

    const changes = [];
    for (const key of SHEET_EDITABLE) {
      const a = before[key] == null ? '' : String(before[key]).trim();
      const b = after[key] == null ? '' : String(after[key]).trim();
      if (a !== b) changes.push({ key, label: (BY_KEY[key] || {}).label || key, from: a, to: b });
    }

    const missing = missingFields(after);
    if (verify && missing.length) {
      return json(res, 400, {
        error: 'Some required information is still blank.',
        missing,
        missingLabels: missing.map(k => (BY_KEY[k] || {}).label || k)
      });
    }

    const now = new Date().toISOString();
    const update = {
      fields: after,
      touched: true,
      updatedAt: now,
      updatedBy: personName || prop.updatedBy || null
    };

    // Which lines the reviewer has already dealt with, so a property picked up
    // again opens where they left it instead of asking them to check everything
    // a second time. Each line carries the value it was ticked against: if that
    // value changes afterwards the tick does not come back, because what they
    // agreed to is no longer what is on file.
    //
    // Display state only. It never decides whether a property counts as
    // confirmed -- missingFields and computeStatus do that, from the values.
    if (verify) {
      update.checked = {};
      update.draftCompletedBy = '';
    } else {
      if (draftBy !== null) update.draftCompletedBy = draftBy;
      const sent = (body.checked && typeof body.checked === 'object') ? body.checked : null;
      if (sent) {
        const checked = {};
        for (const f of FIELDS) {
          const c = sent[f.key];
          if (!c || typeof c !== 'object') continue;
          checked[f.key] = {
            v: String(c.v == null ? '' : c.v).slice(0, 600),
            s: c.s === 'editing' ? 'editing' : 'confirmed'
          };
        }
        update.checked = checked;
      }
    }

    if (verify) {
      update.verified = true;
      update.verifiedAt = now;
      update.verifiedBy = personName;
      // Stamped rather than typed, so the report always carries a real date.
      update.fields = Object.assign({}, after, {
        completedBy: personName,
        completedDate: now.slice(0, 10)
      });
      update.verifiedAction = changes.length ? 'corrected' : 'confirmed';
      // What the signature covers, so a later new question does not reopen it.
      update.verifiedKeys = answeredKeys(after);
    }

    if (changes.length || verify) {
      const history = Array.isArray(prop.history) ? prop.history.slice(-49) : [];
      history.push({
        at: now,
        by: personName || 'unknown',
        action: verify ? (changes.length ? 'corrected' : 'confirmed') : 'saved',
        changes
      });
      update.history = history;
    }

    await ref.set(update, { merge: true });

    const merged = Object.assign({}, prop, update);
    const regional = await recomputeRegional(waveId, prop.rmSlug);

    return json(res, 200, {
      ok: true,
      property: {
        id: propertyId,
        fields: merged.fields,
        verified: !!merged.verified,
        touched: true,
        status: computeStatus(merged),
        missing: missingFields(merged.fields),
        verifiedAt: merged.verifiedAt || null,
        verifiedBy: merged.verifiedBy || null,
        checked: merged.checked || null,
        draftCompletedBy: merged.draftCompletedBy || '',
        updatedAt: now,
        changeCount: (merged.history || []).length
      },
      regional,
      changed: changes.length
    });
  } catch (e) {
    return json(res, 500, { error: String((e && e.message) || e) });
  }
};
