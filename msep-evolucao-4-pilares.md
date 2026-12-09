# Plano Técnico: Evolução MSEP 4 Pilares (Cronograma, Diário, Avaliação Oficial & Dedicação)

## Objetivo
Elevar o Sistema de Avaliação SENAI ao padrão integral dos documentos oficiais da MSEP anexados (Formulário FR 93, SA/Plano de Aula/Instrumento de Registro `C/R`, Tabela de Níveis de Desempenho e Ciclo Diagnóstica/Formativa/Somativa), conectando ponta a ponta:
**Curso (Mensal/Semestral/Anual) → Cronograma FR 93 → Diário Sequencial (45 min/aula) → Totem de Saídas de Sala → Instrumento de Registro (Aluno × Docente) → Painel de Dedicação & Aproveitamento (Gestão, Docente e Aluno).**

## Decisões Aprovadas
- **Hora-aula padrão (QA)**: `45 minutos` por aula (ex: 5 aulas = 225 min = 3h45).
- **Legenda oficial do Instrumento de Registro**: `C` (Realizou) / `R` (Não Realizou) / `—` (Pendente / Não Avaliado), com **2 colunas lado a lado** (`Aluno` Autoavaliação × `Docente` Heteroavaliação) e migração automática de dados legados (`S` → `C`, `N` → `R`).
- **Integração Cronograma ↔ Diário Sequencial**: Diário herda datas, QA e assunto/SA do Cronograma, permite presença cheia ou parcial (`0` a `QA` aulas, além de Atestado/Atraso), recalcula faltas/frequência sem dados aleatórios e marca automaticamente a sub-linha **Executado** no Cronograma.
- **Escopo**: Todos os 4 pilares integrados.

---

## Pilar 1 — Cronograma Oficial MSEP (FR 93) por Curso/Turma
1. **Regime do Curso**: Seletor `Mensal` / `Semestral` / `Anual` com preenchimento assistido de datas e rótulo dinâmico no cabeçalho e rodapé ("Total de aulas no mês / semestre / ano").
2. **Correção do Bug dos Dias da Semana + Multi-seleção**: Checkboxes `Seg (1)`, `Ter (2)`, `Qua (3)`, `Qui (4)`, `Sex (5)`, `Sáb (6)` + campo para excluir **Feriados / Recessos** (datas DD/MM/AAAA separadas por vírgula).
3. **Duas sub-linhas por Assunto (Previsto × Executado)**:
   - Faixa superior: **Previsto** (`#C4D79B` verde-oliva oficial), **Situação Formativa** (`#B1A0C7` lilás), **Situação Somativa** (`#002060` azul marinho) ou **Entrega de Relatórios** (`#FF0000` vermelho).
   - Faixa inferior: **Executado** (`#00B0F0` azul ciano), preenchível manualmente ou automaticamente pelo Diário Sequencial ao lançar chamada naquela data.
4. **Governança Professor & Coordenador**:
   - Armazenamento isolado por turma/curso em `appData.cronogramas[classId]` (além de sync com `/api/cronogramas` e `localStorage`).
   - Registro de autoria (`elaboradoPor`, `perfilElaborador`: Docente ou Coordenador, `statusHomologacao`: Rascunho / Homologado pela Coordenação).
   - Botão de **Plano de Aula da Data** (Página 4 do PDF): clicar em qualquer data do cabeçalho abre o modal de **Plano de Aula** (Nº aulas, Capacidades, Conhecimentos, Estratégias, Recursos/Ambientes, Critérios, Instrumentos e Referências).

## Pilar 2 — Diário Sequencial Vinculado ao Cronograma
1. **Fonte Única de Datas**: `getDiarioDatesForActiveClass()` lê automaticamente as datas do Cronograma da turma ativa (com fallback para datas manuais se ainda não houver cronograma).
2. **Cabeçalho Rico por Data**: Exibe `Data (DD/MM)`, `Dia da Semana`, `QA (ex: 5 aulas = 225 min)`, tag do `Assunto/SA` previsto no Cronograma e indicador visual de `Executado`.
3. **Lançamento de Presença Real (Cheia ou Parcial)**:
   - Clique rápido alterna `P` (todas as QA presentes) → `F` (todas faltas) → `A` (Atestado) → `T` (Atraso / Parcial) ou permite clique-direito / seletor de **presença parcial** (ex: `3/5` aulas presentes = 2 faltas).
   - Remoção definitiva do `Math.random()` de faltas; todas as colunas (`Presenças QA`, `Faltas QA`, `% Frequência`, `Atestados`, `Tempo Aproveitado %`) são calculadas em tempo real.
4. **Espelhamento Automático no Cronograma**: Ao registrar presença em uma data, o sistema marca automaticamente a sub-linha **Executado** (azul ciano) no assunto correspondente daquela data no Cronograma FR 93.

## Pilar 3 — Avaliação MSEP Oficial (Fiel ao PDF de 6 Páginas)
1. **Normalização sem Viés Otimista (`calculateStudentGrade`)**:
   - Helper `normalizarMencaoMSEP(val)`: converte legado `S` → `C`, `N` → `R`, mantém `C`, `R` e `""` (Pendente `—`).
   - Critério **não avaliado (`—`)** **não conta como atingido**, diferenciando "Aguardando Avaliação" de "Aprovado" ou "Recuperação".
   - Separação clara de **Avaliação Diagnóstica**, **Formativa** e **Somativa**, além de **Vertente (`Processo` vs `Produto`)** e **Instrumento de Avaliação**.
2. **Instrumento de Registro Oficial (Página 5 do PDF)**:
   - Modo de visualização na aba Matriz / Instrumento Individual com **duas colunas lado a lado**: `Resultado -> Aluno (Autoavaliação)` e `Resultado -> Docente (Heteroavaliação)` usando a legenda oficial **`C = Realizou`** e **`R = Não Realizou`** (`— = Pendente`).
   - **Detector de Divergência (IA Pedagógica)**: destaca visualmente quando `Aluno = C` e `Docente = R` (ponto cego) e gera sugestão de feedback formativo em 2ª pessoa.
3. **Tabela de Níveis de Desempenho Dinâmica (Página 6 do PDF)**:
   - Alinhada aos 6 níveis oficiais da MSEP (Nível 6 = 100 até Nível 1 = 15) com contagem exata dos críticos `(X)` e desejáveis `(Y)` da UC.

## Pilar 4 — Motor de Dedicação & Aproveitamento de Tempo (Gestão, Docente e Aluno)
1. **Função Central `calcularMetricasDedicacaoAluno(studentId, filtroDataISO = null)`**:
   - Calcula em minutos reais (`QA × 45 min`):
     - `minutosPrevistosUC` / `minutosPresencaReal`
     - `minutosForaBanheiro` (dispersão / pessoal)
     - `minutosForaAtividadeUC` (externa ligada ao conteúdo — **soma** no aproveitamento!)
     - `minutosForaExternoNaoConteudo` (SESI / institucional não pertencente ao conteúdo — **abonado / destacado para a gestão**)
     - `minutosForaEnfermaria`
     - `minutosEfetivosAproveitados = max(0, minutosPresencaReal - minutosForaBanheiro - minutosForaExternoNaoConteudo - minutosForaEnfermaria)` (já que `atividade_uc` é tempo produtivo de conteúdo!)
     - `percentualAproveitamento` (sobre o tempo de presença e sobre o total da UC)
     - **Radar Preditivo de Risco (IA)**: classifica cada aluno em `Excelente`, `Atenção` ou `Risco Pedagógico` cruzando Frequência + Dispersão + Critérios Críticos `R`.
2. **Painel Consolidado para Gestão / Equipe Docente** (dentro da aba `Controle de Saídas & Dedicação` + resumo no Dashboard):
   - Tabela completa da turma com: Frequência %, Tempo Útil na UC (h/min e %), Ativ. Externa da UC, Banheiro/Dispersão, Externo Não-Conteúdo (SESI), Nível MSEP e Alerta Preditivo + botão **Imprimir Relatório de Dedicação da Turma (Gestão/Conselho)**.
3. **Portal do Aluno ("Meu Espelho de Dedicação & Aproveitamento")**:
   - Cartão visual no Portal do Aluno mostrando:
     - Aproveitamento de **Hoje** e **Total da UC** (barra segmentada colorida: Em Sala + Prática UC vs Banheiro vs Externo/SESI vs Faltas).
     - Autoavaliação direta (`C` / `R`) de cada critério da UC comparada lado a lado com a avaliação do Docente (`C` / `R`).
