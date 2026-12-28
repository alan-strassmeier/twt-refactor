const usesWhiteMartinsCtes = (...values) => values.some(value =>
  value === true || /white\s*martins/i.test(String(value || '')));

const cteNumbersFromData = data => [...new Set([
  ...(Array.isArray(data?.cteNumbers) ? data.cteNumbers : []),
  ...(Array.isArray(data?.shipments) ? data.shipments.map(item => item?.cte) : [])
].map(value => String(value || '').trim())
  .filter(value => /^\d+(?:-\d+)?$/.test(value))
  .map(value => value.split('-')[0].replace(/^0+(?=\d)/, ''))
  .filter(value => value !== '0'))];

const cteReference = data => {
  const numbers = cteNumbersFromData(data);
  if (!numbers.length) throw Object.assign(new Error(
    `CT-e não identificado para a fatura ${data?.invoice?.id || data?.id || ''} da White Martins. Confira os documentos antes do envio.`
  ), { statusCode: 409, expose: true, retryable: false });
  return `${numbers.length === 1 ? 'CT-e' : 'CT-es'} ${numbers.join(', ')}`;
};

const whiteMartinsData = data => usesWhiteMartinsCtes(
  data?.billingWhiteMartins, data?.client?.tradeName, data?.client?.name);

module.exports = { usesWhiteMartinsCtes, cteNumbersFromData, cteReference, whiteMartinsData };
