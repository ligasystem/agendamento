/** Erro de negócio com código estável, para o agente de IA decidir o próximo passo. */
export class AppError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public details?: unknown,
  ) {
    super(message);
  }
}

export const notFound = (what: string) => new AppError(404, 'NAO_ENCONTRADO', `${what} não encontrado`);
export const forbidden = (msg = 'Acesso negado para este papel') => new AppError(403, 'ACESSO_NEGADO', msg);
