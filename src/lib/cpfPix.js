// [2026-12] CPF/CNPJ de uma extração de Pix (lido no PDF, pode vir parcial/mascarado) -- guarda só os dígitos.
// Menos de 6 dígitos não identifica ninguém; mais de 14 não é CPF/CNPJ (lixo de OCR).
export const soDigitos = (v) => String(v ?? '').replace(/\D/g, '');

export function cpfParaGravar(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const d = soDigitos(v);
  return d.length >= 6 && d.length <= 14 ? d : null;
}
