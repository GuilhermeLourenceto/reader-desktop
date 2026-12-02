# Arquitetura do Reader Desktop

Para começar a contribuir, consulte [DEVELOPMENT.md](DEVELOPMENT.md). O aplicativo é independente do código Android externo: a compilação usa os arquivos em `desktop/`, Electron, React e esbuild. O SDK original do LNReader está versionado em `vendor/lnreader/`.

## Organização do código

```text
desktop/
├── src/
│   ├── main.cjs                # Inicialização Electron e IPC
│   ├── preload.cjs             # Ponte de APIs para o renderer
│   ├── renderer.jsx            # Composição, navegação e estado do App
│   ├── plugin-worker.js        # Entrada do Worker de extensões
│   ├── components/             # Icon, Spinner, DesktopErrorBoundary
│   ├── features/
│   │   ├── library/            # Biblioteca, detalhes e grid virtualizado
│   │   ├── reader/             # Leitura, temas, controles e carregamento
│   │   ├── downloads/          # Fila, cancelamento e arquivos offline
│   │   ├── sources/            # Pesquisa, filtros e paginação de fontes
│   │   ├── updates/            # Atualizações e verificação de capítulos
│   │   ├── history/            # Histórico de leitura
│   │   ├── settings/           # Configurações e diagnósticos
│   │   └── onboarding/         # Primeiro acesso e traduções do assistente
│   ├── domain/                 # Regras de biblioteca, novels, leitura e fontes
│   ├── state/                  # Hidratação, snapshot e preferências padrão
│   ├── infrastructure/         # Política de rede e diagnósticos
│   ├── services/               # Adaptações de APIs do navegador
│   ├── i18n/                   # Catálogo original e tabelas de tradução
│   │   └── catalogs/          # Traduções adicionais por área
│   ├── styles/                 # Estilos agrupados por tela
│   └── ...                     # Entrypoints, persistência e backups
├── vendor/lnreader/            # Snapshot original e licença
├── test/                       # Testes Node e jornadas Electron
├── scripts/                    # Verificações e manutenção
└── build.mjs
```

Os arquivos de entrada `main.cjs`, `preload.cjs`, `renderer.jsx` e `plugin-worker.js` permanecem em seus caminhos originais para preservar o empacotamento. As regras compartilhadas ficam em `domain/`, a serialização da interface em `state/` e a política de rede/diagnósticos em `infrastructure/`. Os serviços centrais de backup e armazenamento em disco permanecem na raiz para preservar os contratos já exercitados pelos testes e pelo build.

## Limites e fluxo

1. A interface React chama os métodos expostos pelo `preload.cjs`; não acessa diretamente os módulos Node.
2. `main.cjs` valida as chamadas IPC e controla janelas, rede e disco.
3. As extensões executam em Web Workers; `sourceClient.js` aplica limites e encaminha operações permitidas.
4. `storage.cjs` mantém metadados em JSON e conteúdo imutável em arquivos SHA-256.
5. A importação e exportação ZIP são processadas por workers, com streaming/ZIP64 e verificações de integridade. Cada exportação possui uma área temporária exclusiva no volume de destino; o coordenador impede duas exportações simultâneas para o mesmo arquivo até a saída do worker. O módulo `backup.cjs` mantém um limite de 512 MiB em rotinas legadas em memória; ele **não é** um teto geral do caminho principal `zipStreaming.cjs`.
6. `renderer.jsx` coordena as telas, mas delega operações complexas às funcionalidades:
   - `features/downloads/downloadActions.js`: downloads, remoção e progresso da fila.
   - `features/library/libraryActions.js`: operações em lote da biblioteca.
   - `features/sources/useSourceBrowse.js`: resultados e paginação de fontes.
   - `features/updates/refreshActions.js`: verificação de obras e atualizações.
   - `features/reader/chapterActions.js`: busca, cache e preparação de capítulos.
   - `features/reader/novelPagingActions.js`: paginação e navegação entre capítulos.

## Regras de manutenção

- Componentes visuais novos entram na funcionalidade correspondente; componentes genéricos vão em `components/`.
- `domain/` não pode depender de React, Electron, DOM ou componentes da interface; `infrastructure/` não pode importar componentes React. O teste `architecture-boundaries.test.cjs` protege essa separação.
- Não acrescentar regras extensas ao `renderer.jsx`; preferir controladores com dependências explícitas.
- Não modificar o SDK em `vendor/` para adaptar a interface Desktop.
- Downloads gravam cada imagem como blob imutável, mas publicam suas referências e o HTML em uma única transação por capítulo; não acumular imagens em memória nem publicar referências de uma revisão incompleta durante a preparação.
- Preservar operações rápidas e responsivas: evitar serialização integral, leituras de disco, tráfego IPC e consultas de rede quando não houver mudanças. Limitar verificações síncronas, manter streaming e validar otimizações por contagem de operações ou benchmarks reproduzíveis. Nunca remover validação de integridade ou comprometer a recuperação de dados apenas para ganhar velocidade.
- Para verificar imports relativos, rodar `npm test` (o teste `source-module-imports.test.cjs` verifica os caminhos locais).
- Antes de distribuir, rodar `npm run build`, `npm run check`, testes Electron e empacotamento Windows/Linux.
- A refatoração é estrutural: alterações de protocolo IPC, dados, formato de backup ou execução de extensões exigem testes específicos.

## Redefinição de dados

A redefinição completa é uma operação IPC exclusiva. O processo principal exige confirmação, verifica operações ativas, suspende backups automáticos e grava um marcador persistente. Na abertura seguinte, antes de carregar a biblioteca, `infrastructure/resetData.cjs` valida o perfil, protege arquivos ZIP e remove somente arquivos internos identificados. Sessões do Electron são limpas pela API do próprio Electron. O estado inicial reutiliza o assistente existente. Um marcador pendente impede a recuperação de uma biblioteca parcialmente apagada. O registro de rotação é removido sem apagar os ZIPs antigos. Não há exclusão recursiva do perfil. Bancos do Chromium como SharedStorage e seus arquivos auxiliares são validados como arquivos, sem confundi-los com diretórios; a limpeza usa também a API de armazenamento do Electron. O marcador distingue preparação de exclusão iniciada: uma falha de inspeção permite cancelar a operação sem perder a biblioteca anterior, enquanto uma limpeza já iniciada deve ser concluída. Marcadores antigos são tratados de maneira conservadora.

## Portabilidade de armazenamento e backups
A consulta de espaço livre é apenas uma otimização: a importação em streaming respeita o tamanho declarado, CRC e os erros reais de escrita do sistema de arquivos, sem reserva fixa de 128 MiB por entrada. Em volumes FUSE/rede conhecidos, a exportação prepara o ZIP em armazenamento temporário seekable e copia sequencialmente para um arquivo privado no destino, publicando por renomeação somente após conclusão. Se o armazenamento temporário local estiver indisponível, a exportação tenta diretamente no destino, quando ele suporta acesso aleatório. A exportação manual oferece também a opção sem downloads, mantendo o manifesto v2 e as demais seções. Membros não utilizados de um wrapper ZIP não são restaurados. Caminhos inseguros, CRC inválido, arquivos duplicados e arquivos obrigatórios ausentes continuam sendo rejeitados. A redefinição permite um diretório de conteúdo diretamente montado em outro volume, sem seguir links simbólicos durante a exclusão.
 
A inicialização diferencia uma biblioteca ausente de uma biblioteca inacessível (permissão, erro de E/S ou volume indisponível), sem recriar o índice ou podar blobs quando uma cópia de recuperação não pode ser lida. Backups de inicialização aguardam as verificações periódicas se o disco escolhido estiver indisponível. A restauração pode reparar fontes e capas locais ausentes ou corrompidas, mantendo as versões locais válidas. Gêneros em lista são exportados como texto para o banco Android, com a lista original preservada nos metadados opcionais do Desktop. Resoluções DNS interrompidas ou travadas liberam a fila sem iniciar uma conexão tardia.

A escrita ZIP usa encadeamento de streams com propagação de falhas para fechar os arquivos de origem quando o destino falha; metadados limitados são lidos em um único buffer, reduzindo cópias e hashes redundantes sem remover a verificação CRC ou SHA-256 dos blobs.

O caminho ZIP em streaming aceita até um milhão de entradas somadas entre o ZIP principal e os arquivos internos, com limites de metadados ajustados ao teto de heap do worker. O teto do worker varia de 512 MiB a 4 GiB conforme a memória total/limite do ambiente (não é uma reserva). JSON pequeno usa cabeçalhos ZIP64 completos sem patches individuais; o diretório central é gravado em lotes. Na importação, blobs pequenos são verificados e reutilizados sem staging individual. Obras Android fora dos favoritos são preservadas quando têm downloads, histórico, progresso ou marcadores, e as baixadas ficam acessíveis no filtro Baixadas. Capas armazenadas são exportadas com caminho relativo ao armazenamento Android, mantendo os metadados Desktop originais. Antes de exportar/restaurar, a última posição de leitura pendente é consolidada.

Para backups diários, arquivos pequenos usam escrita ZIP única depois da verificação de SHA-256. O índice local fornece apenas dicas de deduplicação de arquivos grandes: a entrada importada e o blob existente continuam verificados, e arquivos diferentes/corrompidos são extraídos normalmente. A operação não depende de IDs iguais entre Android e PC; sem uma dica correspondente, usa o fluxo padrão.

O workflow `archive-scale-stress.yml` exercita 80 mil obras, 480 mil capítulos, mais de 240 mil entradas ZIP, 3 GiB de payload sintético com deduplicação de blobs físicos, importação repetida e mesclagem. A verificação independente usa `java.util.zip.ZipFile`, a API de leitura do módulo Android original; não equivale a um teste em um dispositivo Android.

## Limitações conhecidas

O estado React ainda mantém metadados da biblioteca em memória; `renderer.jsx` continua responsável por parte dos efeitos e pela composição do leitor. A modularização pode prosseguir em etapas pequenas, sem reescrita geral. Web Workers isolam a execução das extensões do renderer, mas não equivalem a processos com memória independente.

## Branch

A `main` concentra o desenvolvimento do Reader Desktop. A versão declarada no código é 0.4.6 Beta; commits posteriores à última versão documentada não são automaticamente releases ou builds testados. O histórico preserva o código Android antigo.
