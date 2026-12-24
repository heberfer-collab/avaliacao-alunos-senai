# Controle de Versões — Sistema Integrado de Gestão e Avaliação SENAI / SESI-SP (MSEP)

> **Ambiente de Produção:** `https://avaliacao.hrftec.com.br` (VPS Ubuntu • Docker Compose • Node.js 20 • MySQL 8.0)  
> **Padrão de Versionamento:** Semantic Versioning (`MAJOR.MINOR.PATCH`)  
> **Última Atualização:** 23/12/2026

---

## [v2.5.0] — 23/12/2026 *(Versão Atual em Produção)*

### 🚀 Adicionado
- **Assistente MSEP — Seleção de Turma Destino e Banco de Tarefas Prontas (`6268acf`)**:
  - Seção **0 — Turma Destino** no Passo 3: permite aplicar o Plano de Ensino em qualquer turma já cadastrada pela Coordenação/Gestão ou criar uma nova turma dedicada à UC sem sobrescrever turmas existentes.
  - Seção **4 — Banco de Tarefas Prontas (`T1` a `T5`)**: sugere automaticamente tarefas práticas contextualizadas à UC/curso (editáveis inline, marcáveis e com inclusão de tarefas próprias) que já nascem vinculadas à Matriz de Avaliação.
  - Botão **`Sugerir Tarefas Prontas da UC`** adicionado também ao modal *Gerenciar Tarefas*.

### 🛠️ Corrigido
- **Parser Real de Planos de Curso em PDF — SENAI-SP (`8d71fba`, `791eccf`, `53b15ba`)**:
  - Removido fallback fixo para *Técnico em Multimídia* ao importar PDFs de outros cursos.
  - Leitura estruturada de todas as páginas do PDF (até 120 págs.) preservando linhas reais via `pdf.js`.
  - Suporte à capa oficial em 2 linhas (`Eixo Tecnológico` + `Habilitação`, ex.: *Técnico em Desenvolvimento de Sistemas*).
  - Filtragem de cabeçalhos da Matriz Curricular (`LEGISLAÇÃO 1º 2º 3º 4º Total`), captura da carga horária **Total** real de cada UC, correção de descrições `undefined` nos cards, botão **`+ Adicionar UC`** e **`Salvar Curso no Portal`**, além de campo de carga horária personalizada no Passo 3.
- **Isolamento de Alunos em Novas Turmas e Ocultação de Relatório Legado (`cd12c4b`)**:
  - Novas turmas criadas nascem isoladas com `0` alunos (não herdam mais os 32 estudantes da turma padrão).
  - O relatório legado *Quadro Consolidado por Aluno e Telas Desenvolvidas (2º A — FDD)* fica oculto em todas as demais turmas/cursos.
  - Corrigido overflow do dropdown *Todas as Situações de Aprendizagem* na Tabela Item C.
- **Infraestrutura e Deploy VPS (`236e4ed`, `8a025d4`)**:
  - Removida completamente a integração legada com a **Vercel** (`vercel.json`, `.vercelignore` e `APP_URL`).
  - Removido `.env` do rastreamento do Git (`git rm --cached .env`) para que deploys futuros na VPS preservem automaticamente as credenciais do MySQL 8.0 e do Google OAuth 2.0.

---

## [v2.4.0] — 22/12/2026

### 🚀 Adicionado
- **Check-in Diário (3 Marcos) & Check-out Antecipado com Dupla Trava (`ea7ab88`)**:
  - Check-in dos estudantes nos 3 marcos do dia (**🌅 Início da Aula**, **☕ Volta do Intervalo**, **🍽️ Volta do Almoço**) via **Totem de Sala**, **Portal do Aluno** e **Painel Docente**.
  - **Check-out Antecipado (`checkout_antecipado`)** protegido por dupla trava (UI + `HTTP 403` no servidor): exige solicitação formal da família pelo *Portal do Responsável Legal* **e** aprovação assinada com cargo (**Professor da Turma**, **Coordenador** ou **Diretor**).
  - Atualização automática do protocolo dos pais para *Check-out Concluído* e contabilização no *Dashboard de Horas Fora* e *Relatório por Responsável*.
- **Computadores Patrimônio SENAI/SESI (Trava Anti-Casa) & Link para o Google Classroom (`d7fcb23`)**:
  - Homologação de estações de laboratório (`/api/estacoes*`) vinculadas a **Nome do PC na rede** + **Nº de Patrimônio SENAI/SESI** + **Sala/Unidade** com token criptográfico por máquina e opção de trava por **IP da rede escolar**.
  - Bloqueio visual e `HTTP 403` no backend para registros feitos de casa/celular sem computador homologado.
  - Link direto para o **Google Classroom** (`/?portal=checkin&turma=...`) com cópia em 1 clique e opção de publicação direta no Classroom.
  - Auditoria do Nome do PC Patrimônio registrada em cada check-in/saída e exportada no CSV.
- **Login Educacional do Aluno (0 Cota GCP) & Saída de Sala pelo Próprio PC (`b06d5ad`)**:
  - Estudantes entram com **E-mail Educacional (`nome.sobrenome@aluno.senai.br`) + senha própria do portal**, reservando a cota de 100 usuários do GCP exclusivamente para Docentes e Coordenação.
  - Novo endpoint isolado **`GET/POST /api/saidas-sala`** permitindo ao aluno registrar saídas temporárias (Banheiro/Água, Curricular Externa, Não Curricular, Enfermaria) e retorno (**Já Voltei**) direto do próprio computador, sincronizado ao vivo com o professor.
  - Ajuste da barra do Totem em modo tela cheia (sem colisão com o botão `×` nativo do navegador).
- **Calendário Escolar Oficial Mod. 370 — Edição Exclusiva do Coordenador (`3008faa`)**:
  - Edição completa (cabeçalho, versão, unidade, diretor, datas oficiais, pincel de dias, compensações de sábado e eventos mensais com destaque colorido) restrita a **Coordenador (`ADMIN`)** e **Gestão Escolar (`GESTAO`)**.
  - Modo **Somente Leitura** automático para Docentes e Estudantes.

---

## [v2.3.0] — 21/12/2026

### 🚀 Adicionado e Corrigido
- **Diário de Classe Sequencial Anual (`78337c7`, `47e3eb0`)**:
  - Exibição contínua do ano inteiro (Jan–Dez, 80 encontros) com cabeçalho fixo em 3 níveis exibindo **Mês** + **Unidade Curricular colorida acima de cada dia**, atalho de salto rápido por mês e marcação **`✓ Todos P`**.
- **Cronograma MSEP (8.50 FR 93) — Paginação A4 e Planejamento Multi-UC (`cce3778`, `5a4e1cb`, `67bec9f`)**:
  - Paginação em blocos equilibrados A4 Paisagem (≤25 colunas/folha) sem cortes na tela nem na impressão/PDF.
  - Planejador 2027 para **1º Termo A (Seg/Sex — 81 encontros)** e **1º Termo B (Ter/Qui — 80 encontros)** do Técnico em Multimídia CFP 8.50 Fernandópolis.
  - Seletor compacto em cascata (`Setor → Curso → Turma`), exclusão de cronogramas (`DELETE /api/cronogramas/:id`) e construtor **`+ Planejamento Multi-UC`**.

---

## [v2.2.0] — 19/12/2026

### 🚀 Adicionado e Corrigido
- **Identidade Visual Oficial SESI-SP & SENAI-SP / FIESP (`cd3e25a`)**: paleta institucional (`#E30613`, `#004789`, `#002F5F`, `#1E2630`, `#F4F6F9`).
- **Portal do Responsável Legal para Menores (`a7fcd3a`, `322f6fb`)**: solicitação pública (`?portal=responsavel`) com motivo, documento mascarado (LGPD), termo legal, protocolo (`SA-YYYY-XXXX`) e proteção de segurança impedindo sobrescrita não autenticada do estado principal.
- **Controle de Saídas Padrão Rede SENAI (`52a5c46`)**: ambientes externos universais, responsável pela saída, **Dashboard de Horas Fora por Estudante** e **Relatório por Nome do Responsável Solicitante**.
- **Dashboard Somativo MSEP (`a75e9a5`)**: cálculo real de KPIs `C/R` e médias por Situação de Aprendizagem.

---

## [v2.1.0] — 14/12/2026

### 🚀 Adicionado
- **Filtro Multi-Setor de Docentes SENAI (`c41d6c5`)**: suporte a múltiplos setores por docente (TI, Movelaria, Metalmecânica, Eletroeletrônica, Gestão) com limpeza visual do cabeçalho.
- **Planejamento em Cascata (`082a8ea`, `926f940`, `c046640`)**: filtro Curso → UC, regimes Mensal/Semestral/Anual, cadastro rápido de UCs/docentes e inclusão da UC `PRAA2`.
- **Autenticação Google OAuth 2.0 Real + Google Classroom API + Copiloto IA Educação**: login via `@docentes.senai.br` com `refresh_token` persistido no MySQL, importação de turmas/alunos e publicação de atividades no Google Classroom.

---

## [v2.0.0] — Base Arquitetural MSEP + MySQL 8.0

- Migração para arquitetura Node.js + MySQL 8.0 (com fallback SQLite nativo local) em container Docker.
- Os 4 pilares MSEP: Cronograma FR 93, Diário vinculado, Autoavaliação C/R, Totem de Saídas de Sala e Auditoria MIGAE.
