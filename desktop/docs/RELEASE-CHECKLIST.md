# Preparação de uma futura release

Este documento é um procedimento de validação, não uma autorização de publicação. A versão permanece a declarada em `package.json`; não criar tags, releases ou mudar a versão durante a preparação. Os comandos de empacotamento usam `--publish never`.

## Antes de decidir a versão

- [ ] Revisar o diff desde a última versão publicada, com foco em integridade e regressões.
- [ ] Verificar os seis jobs do CI para o SHA candidato; registrar testes ignorados e falhas ambientais.
- [ ] Conferir dependências com `npm audit --omit=dev` e revisar alertas do Electron e instalador; não aplicar atualizações major automaticamente.
- [ ] Validar instalação limpa e atualização sobre a versão anterior no Windows, AppImage e DEB no Linux; conferir preservação do perfil, ícones e atalhos.
- [ ] Conferir desinstalação e reinstalação sem apagar bibliotecas ou backups não autorizados.
- [ ] Testar leitura, histórico, paginação, fontes, login, downloads, reset e recuperação após fechamento inesperado.
- [ ] Medir inicialização, RAM (RSS/PSS), latência da interface e downloads em HD/SSD, 2–4 GB de RAM e GPUs integradas/AMD/Intel/NVIDIA quando disponíveis. Não afirmar ganhos não medidos.

## Compatibilidade LNReader (prioridade)

- [ ] Testar backups Android originais (legado e v2) e Desktop, com e sem downloads; testar ZIP exportado no Android em perfil descartável.
- [ ] Conferir IDs, categorias, progresso, marcadores, imagens, código das fontes, preferências representáveis e arquivos desconhecidos; manter o original do backup.
- [ ] Verificar arquivo grande ZIP64, armazenamento por links simbólicos e caminho FUSE, sem enfraquecer proteção de reset.
- [ ] Executar matriz de fontes originais e registrar resultados por fonte. Diferenciar falhas de autenticação, DNS/TLS, timeout, erros de extensão e bugs Desktop. Não tratar um job diagnóstico verde como compatibilidade universal.
- [ ] Comparar falhas reproduzíveis com LNReader Android, nas mesmas condições quando possível; preservar SDK original e sessões isoladas.

## Preparar os artefatos (sem publicar)

```sh
cd desktop
npm ci
npm run setup
npm run check
npm run build
# Windows
npm run dist:win
# Linux
npm run dist:linux
```

Verificar os instaladores gerados em `release/`, calcular SHA-256 dos arquivos finais e registrar plataforma, arquitetura, commit e eventuais limitações (assinatura digital, requisitos FUSE e hardware não testado). A geração local ou no CI não publica uma release.

Somente após autorização explícita: escolher a versão, atualizar manifesto e lockfile de forma consistente, consolidar as notas de desenvolvimento no [histórico de versões](../CHANGELOG.md), testar o commit exato, criar tag e publicar os artefatos verificados. Não alterar o número da versão agora.

Consulte [desenvolvimento](DEVELOPMENT.md) e [compatibilidade e segurança](COMPATIBILIDADE-SEGURANCA.md).
