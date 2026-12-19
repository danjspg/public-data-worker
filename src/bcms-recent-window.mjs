export function recentWindowStart(sourceFreshnessAt) {
  const date = Date.parse(sourceFreshnessAt);
  if (!Number.isFinite(date)) throw new Error('BCMS recent acquisition requires a valid source freshness timestamp');
  return new Date(date - 35 * 86400000).toISOString().slice(0, 10);
}

export function recentSourceSql(resourceId, cursor, limit, sourceFreshnessAt) {
  if (!/^[a-f0-9-]{36}$/.test(resourceId)) throw new Error('Invalid BCMS resource ID');
  const id = Number(cursor), count = Number(limit);
  if (!Number.isSafeInteger(id) || id < 0 || !Number.isSafeInteger(count) || count < 1 || count > 1000) throw new Error('Invalid BCMS page bounds');
  const cutoff = recentWindowStart(sourceFreshnessAt);
  return `SELECT * FROM "${resourceId}" WHERE "_id" > ${id} AND ("CN_Validation_Date" >= TIMESTAMP '${cutoff}' OR "CN_Date_Submitted_or_Received" >= TIMESTAMP '${cutoff}' OR "CCC_Date_Validated" >= TIMESTAMP '${cutoff}') ORDER BY "_id" ASC LIMIT ${count}`;
}
