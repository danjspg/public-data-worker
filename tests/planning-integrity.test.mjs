import test from 'node:test';
import assert from 'node:assert/strict';
import {
  canonicalEplanApplicationUrl,
  sanitizeFinalGrantDate,
  sanitizePlanningLifecycleFields,
} from '../src/planning-integrity.mjs';
import { mapNationalEplanApplication } from '../src/eplan-national-fallback.mjs';
import {
  mapCorkCityApasLifecycle,
  mapNationalAgileLifecycle,
} from '../src/agile-official-fallback.mjs';

const CHECKED_AT = '2026-12-22T09:00:00.000Z';
const NOW = new Date(CHECKED_AT);

test('worker canonical ePlan links use the authoritative authority path and clean references', () => {
  assert.equal(
    canonicalEplanApplicationUrl('DONEGAL', '2660166'),
    'https://www.eplanning.ie/DonegalCC/AppFileRefDetails/2660166/0',
  );
  assert.equal(
    canonicalEplanApplicationUrl('GALWAYCITY', '2621 '),
    'https://www.eplanning.ie/GalwayCity/AppFileRefDetails/2621/0',
  );
  assert.equal(canonicalEplanApplicationUrl('UNKNOWN', '1'), null);
});

test('worker final-grant safeguard clears contradictory grants but preserves valid appeal grants', () => {
  assert.equal(sanitizeFinalGrantDate({
    decision_text: 'REFUSED',
    final_grant_date: '2026-08-21',
  }), null);
  assert.equal(sanitizeFinalGrantDate({
    decision_text: 'WITHDRAWN',
    final_grant_date: '2026-08-21',
  }), null);
  assert.equal(sanitizeFinalGrantDate({
    decision_text: 'APPLICATION DECLARED INVA',
    final_grant_date: '2026-08-21',
  }), null);
  assert.equal(sanitizeFinalGrantDate({
    decision_text: 'REFUSED',
    final_grant_date: '2026-08-21',
    appeal_decision_text: 'Grant permission on appeal',
  }), '2026-08-21');
  assert.equal(sanitizeFinalGrantDate({
    decision_text: 'SPLIT DECISION(PERMISSION & REFUSAL)',
    final_grant_date: '2026-08-21',
  }), '2026-08-21');
  const sanitized = sanitizePlanningLifecycleFields({
    decision_text: 'Refuse Permission',
    final_grant_date: '2026-10-01',
  });
  assert.equal(sanitized.final_grant_date, null);
});

test('national ePlan fallback canonicalises source links and removes contradictory grant dates', () => {
  const refused = mapNationalEplanApplication({
    PlanningAuthority: 'Donegal County Council',
    ApplicationNumber: '2660166',
    ApplicationStatus: 'DECISION MADE',
    Decision: 'REFUSED',
    DecisionDate: Date.UTC(2026, 7, 21),
    GrantDate: Date.UTC(2026, 7, 21),
    ETL_DATE: Date.UTC(2026, 11, 22),
    LinkAppDetails: 'http://www.eplanning.ie/CarlowCC/AppFileRefDetails/2660166/0',
  }, 'DONEGAL', { checkedAt: CHECKED_AT });
  assert.equal(refused.source_url, 'https://www.eplanning.ie/DonegalCC/AppFileRefDetails/2660166/0');
  assert.equal(refused.final_grant_date, null);

  const granted = mapNationalEplanApplication({
    PlanningAuthority: 'Donegal County Council',
    ApplicationNumber: '2660167',
    ApplicationStatus: 'FINAL GRANT',
    Decision: 'CONDITIONAL',
    DecisionDate: Date.UTC(2026, 7, 20),
    GrantDate: Date.UTC(2026, 7, 21),
    ETL_DATE: Date.UTC(2026, 11, 22),
    LinkAppDetails: 'https://www.eplanning.ie/DonegalCC/AppFileRefDetails/2660167/0',
  }, 'DONEGAL', { checkedAt: CHECKED_AT });
  assert.equal(granted.final_grant_date, '2026-08-21');
});

test('Agile fallback lifecycle mappings do not model grants on refused decisions', () => {
  const cork = mapCorkCityApasLifecycle({
    PlanningRefNo: '26/44587',
    recievedDate: Date.UTC(2026, 2, 10),
    appStatus: 'Decision Issued',
    Decision: 'Refused',
    decisionDate: Date.UTC(2026, 11, 1),
    finalgrantdate: Date.UTC(2026, 11, 15),
  }, { checkedAt: CHECKED_AT });
  assert.equal(cork.decision_text, 'Refused');
  assert.equal(cork.final_grant_date, null);

  const national = mapNationalAgileLifecycle({
    PlanningAuthority: 'Wexford County Council',
    ApplicationNumber: 'WEB3733/26',
    ApplicationStatus: 'DECISION MADE',
    Decision: 'REFUSED',
    DecisionDate: Date.UTC(2026, 10, 23),
    GrantDate: Date.UTC(2026, 10, 24),
    ETL_DATE: Date.UTC(2026, 11, 17),
  }, 'WEXFORD', { checkedAt: CHECKED_AT, now: NOW });
  assert.equal(national.decision_text, 'Refused');
  assert.equal(national.final_grant_date, null);
});
