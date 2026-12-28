// Validação estrutural: não substitui a confirmação de CEP/município na origem.
const isValidPostalCode = (value) => {
  const normalized = String(value ?? '').replace(/\D/g, '');
  return /^\d{8}$/.test(normalized) && normalized !== '00000000';
};

module.exports = { isValidPostalCode };
