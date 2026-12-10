---
tipo: referencia
status: a-avaliar
data: 2026-12-10
projeto: "[[LigaSystem]]"
tags: [api, documentacao, clientes, integracao]
---
# Documentação de API para clientes

Objetivo: decidir como guardar e publicar a documentação das APIs do LigaSystem para entregar a uma clínica que pedir integração. Vamos oferecer isso aos nossos clientes.

## Referência
- https://app.conceive.net.br/api/docs/
  - Sem login, a página só mostra "Conceive API" e o link para o login (Django). O conteúdo não foi visto.
  - Pelo caminho dos arquivos estáticos (`drf-yasg/swagger-ui-dist`), parece ser Swagger UI gerado do OpenAPI pelo Django REST Framework. É inferência, não conferido.
  - Para avaliar autenticação, grupos de rotas, exemplos e o "try it out", é preciso abrir logado ou ter o arquivo OpenAPI deles.

## O que já temos
- `docs/openapi.yaml`, servido em `/docs/openapi.yaml`: é o contrato das tools do agente (LigaZap), não a API inteira.
- Rotas em `/api/v1`, com autenticação por chave (`Authorization: Bearer`, com papéis) ou sessão de usuário.

## A avaliar
- Gerar o OpenAPI de todas as rotas a partir dos schemas Zod e publicar uma página de documentação (Swagger UI, Redoc ou Scalar), protegida ou pública.
- Chave de API por clínica cliente, com papéis e escopo, e um guia de primeiros passos.
- Versionamento (`/api/v1`) e registro de mudanças para os clientes.
