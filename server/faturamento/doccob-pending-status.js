const { findDoccobForInvoice } = require('./r2-doccob');

// Read-only projection: keep the processing queue and delivery history intact.
const withLocatedDoccob = (record, doccob) => {
  if (record?.reason !== 'doccob' || !doccob?.invoice) return record;
  const digits = value => String(value || '').replace(/\D/g, '');
  if (digits(doccob.invoice.id) !== digits(record.invoiceId)
    || digits(doccob.invoice.clientCnpj) !== digits(record.clientCnpj)) return record;
  return { ...record, reason: 'queued', message: '', doccobLocated: true };
};

const resolveDoccobPendingStatus = async (records, { findDoccob = findDoccobForInvoice } = {}) => {
  const result = [...records];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, result.length) }, async () => {
    while (next < result.length) {
      const index = next++;
      const record = result[index];
      if (record?.reason !== 'doccob') continue;
      try {
        const doccob = await findDoccob({ invoiceId: record.invoiceId,
          clientCnpj: record.clientCnpj, issuedAt: record.issuedAt });
        result[index] = withLocatedDoccob(record, doccob);
      } catch {
        // A failed/unavailable lookup must never clear the warning.
      }
    }
  }));
  return result;
};

module.exports = { withLocatedDoccob, resolveDoccobPendingStatus };
