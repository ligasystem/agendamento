-- FHIR R4 somente leitura (ADR-061): papel de chave de API para sistemas que leem a agenda (prontuário, RIS, BI).
-- Só lê /fhir/R4; não acessa a API do backoffice nem a interface web.
ALTER TYPE api_role ADD VALUE IF NOT EXISTS 'integracao_fhir';
