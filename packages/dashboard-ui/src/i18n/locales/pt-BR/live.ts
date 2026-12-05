import type en from '../en'
import type { Translation } from '../../translation'

export default {
  'live.preview.loading': 'Conectando à pré-visualização…',
  'live.preview.delayed': 'Pré-visualização atrasada',
  'live.preview.reconnecting': 'Reconectando…',
  'live.preview.disconnected': 'Desconectado',
  'live.preview.expired': 'Link expirado',
  'live.preview.sessionEnded': 'Sessão encerrada',
  'live.preview.runEnded': 'Execução encerrada',
  'live.preview.memberEnded': 'Este teste terminou enquanto a execução continua',
  'live.preview.unavailable': 'A pré-visualização ao vivo não está disponível aqui',
  'live.preview.noStream':
    'nenhuma pré-visualização ao vivo para este destino; a lista de etapas continua avançando',
  'live.preview.waitingGaveUp':
    'esperou pela visualização ao vivo, mas nada chegou; a lista de etapas continua avançando',
  'live.preview.waitingGaveUpLabel': 'desistiu',
  'live.preview.action.reconnect': 'Reconectar',
  'live.preview.action.refresh': 'Atualizar',
  'live.preview.action.startFresh': 'Começar do zero',
  'live.preview.dotName.green': 'Pré-visualização ao vivo funcionando',
  'live.preview.dotName.amber': 'Pré-visualização ao vivo atrasada',
  'live.preview.dotName.red': 'Pré-visualização ao vivo parada',
  'live.preview.dotMeaning.green': 'Os quadros estão chegando do navegador.',
  'live.preview.dotMeaning.amber':
    'O quadro mais recente está atrasado, ou a pré-visualização está se reconectando.',
  'live.preview.dotMeaning.red': 'A pré-visualização parou de receber quadros.',
  'live.preview.frameTitle': 'pré-visualização ao vivo',
  'live.config.targetNotFound':
    'O destino selecionado “{{name}}” não foi encontrado na configuração do espaço de trabalho',
  'live.config.webTargetMissingUrl': 'O destino web selecionado “{{name}}” está sem URL',
  'live.session.stepFailed': 'A etapa {{number}} falhou: {{error}}',
  'live.session.stepBusy': 'Etapa já em andamento: {{step}}',
  'live.session.notReady': 'A sessão ao vivo não está pronta',
  'live.session.busyOrNotReady': 'A sessão ao vivo está ocupada ou não está pronta',
  'live.pane.fallbackTitle': 'Sessão ao vivo',
  'live.pane.draft.invalid': 'Rascunho inválido',
  'live.pane.draft.saved': 'Rascunho salvo',
  'live.pane.draft.unsaved': 'Usando rascunho não salvo',
  'live.pane.runAll': 'Executar todas as etapas',
  'live.pane.stopAll': 'Parar todas as etapas',
  'live.pane.stopping': 'Parando…',
  'live.pane.endSession': 'Encerrar sessão ao vivo',
  'live.pane.restartSession': 'Reiniciar sessão ao vivo',
  'live.pane.closeLiveMode': 'Fechar o modo ao vivo',
  'live.pane.startFreshSession': 'Iniciar uma nova sessão',
  'live.pane.hooksStale':
    'A ordem ou os nomes dos hooks mudaram depois que esta sessão ao vivo começou. Continue usando a sessão descartável atual ou reinicie para aplicar os hooks de preparação e de limpeza mais recentes.',
  'live.pane.signedOut':
    'O estado de autenticação “{{name}}” do destino “{{target}}” não foi encontrado ou não pôde ser lido, então esta sessão começou sem login. Faça login aqui e use Salvar estado de autenticação para capturá-lo.',
  'live.pane.idleTitle': 'O modo ao vivo é específico de um destino',
  'live.pane.idleDescription':
    'Este espaço executa o rascunho atual do editor visual no destino selecionado. As sessões são descartáveis, e as alterações do rascunho só são mantidas quando você salva o teste.',
  'live.pane.connecting': 'Conectando ao navegador…',
  'live.pane.address.startUrl': 'URL inicial configurada',
  'live.pane.address.androidDevice': 'Dispositivo Android',
  'live.pane.address.iosDevice': 'Dispositivo iOS',
  'live.pane.address.back': 'Voltar',
  'live.pane.address.forward': 'Avançar',
  'live.pane.address.refresh': 'Atualizar a página',
  'live.pane.address.copy': 'Copiar URL',
  'live.pane.address.copied': 'URL copiada',
  'live.pane.tab.reasoning': 'Raciocínio',
  'live.pane.tab.env': 'Ambiente',
  'live.pane.tab.network': 'Rede',
  'live.pane.tab.console': 'Console',
  'live.pane.tab.aria': 'Árvore ARIA',
  'live.pane.hook.noVariables': 'Este hook não emitiu nenhuma variável',
  'live.pane.hook.emittedVariables': 'Variáveis emitidas',
  'live.pane.hook.noOutputTitle': 'Nenhuma saída de hook ainda',
  'live.pane.hook.noOutputDescription':
    'Conecte uma sessão ao vivo, execute um hook de limpeza ou encerre a sessão atual para capturar a saída dos hooks.',
  'live.pane.hook.withStatus': '{{name}} ({{status}})',
  'live.pane.test.setupHooks': 'Hooks de preparação',
  'live.pane.test.teardownHooks': 'Hooks de limpeza',
  'live.pane.test.noSetupHooks': 'Nenhum hook de preparação próprio do teste',
  'live.pane.test.noTeardownHooks': 'Nenhum hook de limpeza próprio do teste',
  'live.pane.test.steps': 'Etapas',
  'live.pane.test.stepNumber': 'Etapa nº {{number}}',
  'live.pane.test.noStepDetail':
    'Este teste ainda não produziu nenhum detalhe de etapa ao vivo. Execute-o a partir da fila para examinar o raciocínio, o console, a rede e a saída dos hooks.',
  'live.pane.reasoning.selectTestDescription':
    'Escolha um teste na fila ao vivo para ver o raciocínio, os logs, os hooks e a atividade de rede dele.',
  'live.pane.reasoning.selectionGone': 'A seleção não está mais disponível',
  'live.pane.reasoning.selectionGoneDescription':
    'Escolha outra etapa no editor visual para examinar o raciocínio dela.',
  'live.pane.reasoning.empty': 'Nenhum raciocínio ainda',
  'live.pane.reasoning.emptyDescription':
    'Execute uma etapa no editor visual ou use Executar todas as etapas para preencher o rastro de raciocínio ao vivo.',
  'live.pane.selectTest': 'Selecione um teste para examiná-lo',
  'live.pane.env.selectTestHook':
    'Selecione um hook do teste ou execute uma etapa para examinar as variáveis e a saída do runJS',
  'live.pane.env.selectStep': 'Selecione uma etapa para examinar as variáveis e a saída do runJS',
  'live.pane.network.hookInTest':
    'Os hooks não capturam a atividade de rede do navegador. Selecione uma etapa do teste para examinar as requisições.',
  'live.pane.network.hook':
    'Os hooks não capturam a atividade de rede do navegador. Selecione uma etapa para examinar as requisições.',
  'live.pane.network.runTest': 'Execute este teste para examinar a atividade de rede dele',
  'live.pane.network.selectStep': 'Selecione uma etapa para examinar a atividade de rede',
  'live.pane.console.runTest': 'Execute este teste para examinar a saída do console',
  'live.pane.console.selectStep': 'Selecione uma etapa para examinar a saída do console',
  'live.authState.save': 'Salvar estado de autenticação',
  'live.authState.replace': 'Substituir estado de autenticação',
  'live.authState.openForm': 'Abrir o formulário para salvar o estado de autenticação',
  'live.authState.description':
    'Capture a sessão atual do navegador para este destino: cookies, localStorage, IndexedDB e o sessionStorage das abas abertas.',
  'live.authState.target': 'Destino',
  'live.authState.name': 'Nome do estado de autenticação',
  'live.authState.nameHint': 'Use letras minúsculas, números e hifens.',
  'live.authState.nameInvalid':
    'O nome do estado de autenticação deve ser um slug em letras minúsculas.',
  'live.authState.savedForTarget': 'Salvos para este destino',
  'live.authState.noneSaved': 'Nenhum estado de autenticação salvo para este destino.',
  'live.authState.willReplace': 'O estado de autenticação existente será substituído.',
  'live.authState.saveFailed':
    'Não foi possível salvar o estado de autenticação “{{name}}” para o destino “{{target}}”.',
  'live.run.title': 'Execução ao vivo',
  'live.run.noRun': 'Nenhuma execução selecionada',
  'live.run.noRunDescription': 'Selecione uma execução de teste para acompanhá-la ao vivo',
  'live.run.cancel': 'Cancelar',
  'live.run.cancelling': 'Cancelando…',
  'live.run.cancelFailed': 'Falha ao cancelar a execução',
  'live.run.viewRunDetail': 'ver os detalhes da execução',
  'live.run.ended': 'execução encerrada',
  'live.run.over': 'esta execução terminou. Ver os detalhes da execução',
  'live.run.metaUnavailable':
    'detalhes da execução indisponíveis; a transmissão ao vivo não é afetada',
  'live.run.gapMarker_one':
    '{{count}} evento perdido (seq. {{from}}–{{to}}). Veja os detalhes da execução',
  'live.run.gapMarker_other':
    '{{count}} eventos perdidos (seq. {{from}}–{{to}}). Veja os detalhes da execução',
  'live.run.remoteProgress': 'Remoto {{remote}}: {{message}}',
  'live.run.remoteProgressPercent': 'Remoto {{remote}}: {{message}} {{percent}}',
  'live.run.remoteProgressNamed': '{{tests}} · {{line}}',
  'live.run.testFallback': 'teste {{number}}',
  'live.steps.empty': 'aguardando a primeira etapa',
  'live.steps.memberFallback': 'membro {{number}}',
  'live.run.retry.suiteAtStep':
    '“{{test}}” falhou na etapa {{step}}. Executando a suíte novamente, tentativa {{attempt}} de {{total}}.',
  'live.run.retry.suite':
    '“{{test}}” falhou. Executando a suíte novamente, tentativa {{attempt}} de {{total}}.',
  'live.run.retry.testAtStep':
    '“{{test}}” falhou na etapa {{step}}. Executando o teste novamente, tentativa {{attempt}} de {{total}}.',
  'live.run.retry.test':
    '“{{test}}” falhou. Executando o teste novamente, tentativa {{attempt}} de {{total}}.',
  'live.run.attempts.viewingEarlier':
    'Mostrando a tentativa {{number}}. A tentativa {{current}} está em execução e aparece na pré-visualização.',
} satisfies Translation<typeof en>
