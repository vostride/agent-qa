import type en from '../en'
import type { Translation } from '../../translation'

export default {
  'live.preview.loading': 'Подключение к предпросмотру…',
  'live.preview.delayed': 'Предпросмотр задерживается',
  'live.preview.reconnecting': 'Повторное подключение…',
  'live.preview.disconnected': 'Отключено',
  'live.preview.expired': 'Срок действия ссылки истёк',
  'live.preview.sessionEnded': 'Сеанс завершён',
  'live.preview.runEnded': 'Запуск завершён',
  'live.preview.memberEnded': 'Этот тест завершился, а запуск продолжается',
  'live.preview.unavailable': 'Предпросмотр в реальном времени здесь недоступен',
  'live.preview.noStream':
    'для этой цели нет предпросмотра в реальном времени — список шагов продолжает обновляться',
  'live.preview.waitingGaveUp':
    'трансляция так и не поступила — список шагов продолжает обновляться',
  'live.preview.waitingGaveUpLabel': 'ожидание прекращено',
  'live.preview.action.reconnect': 'Переподключиться',
  'live.preview.action.refresh': 'Обновить',
  'live.preview.action.startFresh': 'Начать заново',
  'live.preview.dotName.green': 'Предпросмотр работает',
  'live.preview.dotName.amber': 'Предпросмотр задерживается',
  'live.preview.dotName.red': 'Предпросмотр остановлен',
  'live.preview.dotMeaning.green': 'Кадры поступают из браузера.',
  'live.preview.dotMeaning.amber': 'Последний кадр запаздывает или предпросмотр переподключается.',
  'live.preview.dotMeaning.red': 'Предпросмотр перестал получать кадры.',
  'live.preview.frameTitle': 'предпросмотр в реальном времени',
  'live.config.targetNotFound':
    'Выбранная цель «{{name}}» не найдена в конфигурации рабочей области',
  'live.config.webTargetMissingUrl': 'У выбранной веб-цели «{{name}}» не указан URL',
  'live.session.stepFailed': 'Шаг {{number}} провален: {{error}}',
  'live.session.stepBusy': 'Шаг уже выполняется: {{step}}',
  'live.session.notReady': 'Интерактивный сеанс не готов',
  'live.session.busyOrNotReady': 'Интерактивный сеанс занят или не готов',
  'live.pane.fallbackTitle': 'Интерактивный сеанс',
  'live.pane.draft.invalid': 'Черновик некорректен',
  'live.pane.draft.saved': 'Сохранённый черновик',
  'live.pane.draft.unsaved': 'Используется несохранённый черновик',
  'live.pane.runAll': 'Выполнить все шаги',
  'live.pane.stopAll': 'Остановить все шаги',
  'live.pane.stopping': 'Остановка…',
  'live.pane.endSession': 'Завершить интерактивный сеанс',
  'live.pane.restartSession': 'Перезапустить интерактивный сеанс',
  'live.pane.closeLiveMode': 'Закрыть интерактивный режим',
  'live.pane.startFreshSession': 'Начать новый сеанс',
  'live.pane.hooksStale':
    'Порядок или имена хуков изменились после начала этого интерактивного сеанса. Продолжайте работать в текущем временном сеансе или перезапустите его, чтобы применить последние хуки подготовки и очистки.',
  'live.pane.signedOut':
    'Состояние авторизации «{{name}}» (цель: {{target}}) не найдено или не читается, поэтому сеанс начат без входа. Войдите здесь, а затем нажмите «Сохранить состояние авторизации», чтобы его записать.',
  'live.pane.idleTitle': 'Интерактивный режим привязан к цели',
  'live.pane.idleDescription':
    'Эта рабочая область выполняет текущий черновик конструктора для выбранной цели. Сеансы временные, а изменения черновика сохраняются, только когда вы сохраняете тест.',
  'live.pane.connecting': 'Подключение к браузеру…',
  'live.pane.address.startUrl': 'Настроенный начальный URL',
  'live.pane.address.androidDevice': 'Устройство Android',
  'live.pane.address.iosDevice': 'Устройство iOS',
  'live.pane.address.back': 'Назад',
  'live.pane.address.forward': 'Вперёд',
  'live.pane.address.refresh': 'Обновить страницу',
  'live.pane.address.copy': 'Копировать URL',
  'live.pane.address.copied': 'URL скопирован',
  'live.pane.tab.reasoning': 'Рассуждения',
  'live.pane.tab.env': 'Окружение',
  'live.pane.tab.network': 'Сеть',
  'live.pane.tab.console': 'Консоль',
  'live.pane.tab.aria': 'Дерево ARIA',
  'live.pane.hook.noVariables': 'Этот хук не выдал ни одной переменной',
  'live.pane.hook.emittedVariables': 'Выданные переменные',
  'live.pane.hook.noOutputTitle': 'Вывода хуков пока нет',
  'live.pane.hook.noOutputDescription':
    'Подключите интерактивный сеанс, выполните хук очистки или завершите текущий сеанс, чтобы получить вывод хуков.',
  'live.pane.hook.withStatus': '{{name}} ({{status}})',
  'live.pane.test.setupHooks': 'Хуки подготовки',
  'live.pane.test.teardownHooks': 'Хуки очистки',
  'live.pane.test.noSetupHooks': 'У этого теста нет своих хуков подготовки',
  'live.pane.test.noTeardownHooks': 'У этого теста нет своих хуков очистки',
  'live.pane.test.steps': 'Шаги',
  'live.pane.test.stepNumber': 'Шаг №{{number}}',
  'live.pane.test.noStepDetail':
    'Этот тест ещё не выдал сведений о шагах в интерактивном режиме. Запустите его из очереди, чтобы посмотреть рассуждения, консоль, сеть и вывод хуков.',
  'live.pane.reasoning.selectTestDescription':
    'Выберите тест в интерактивной очереди, чтобы увидеть его рассуждения, журналы, хуки и сетевую активность.',
  'live.pane.reasoning.selectionGone': 'Выбранный элемент больше недоступен',
  'live.pane.reasoning.selectionGoneDescription':
    'Выберите другой шаг в конструкторе, чтобы посмотреть его рассуждения.',
  'live.pane.reasoning.empty': 'Рассуждений пока нет',
  'live.pane.reasoning.emptyDescription':
    'Выполните шаг из конструктора или нажмите «Выполнить все шаги», чтобы заполнить трассу рассуждений.',
  'live.pane.selectTest': 'Выберите тест, чтобы посмотреть его',
  'live.pane.env.selectTestHook':
    'Выберите хук теста или выполните шаг, чтобы посмотреть переменные и вывод runJS',
  'live.pane.env.selectStep': 'Выберите шаг, чтобы посмотреть переменные и вывод runJS',
  'live.pane.network.hookInTest':
    'Хуки не записывают сетевую активность браузера. Выберите шаг теста, чтобы посмотреть запросы.',
  'live.pane.network.hook':
    'Хуки не записывают сетевую активность браузера. Выберите шаг, чтобы посмотреть запросы.',
  'live.pane.network.runTest': 'Запустите этот тест, чтобы посмотреть его сетевую активность',
  'live.pane.network.selectStep': 'Выберите шаг, чтобы посмотреть сетевую активность',
  'live.pane.console.runTest': 'Запустите этот тест, чтобы посмотреть вывод консоли',
  'live.pane.console.selectStep': 'Выберите шаг, чтобы посмотреть вывод консоли',
  'live.authState.save': 'Сохранить состояние авторизации',
  'live.authState.replace': 'Заменить состояние авторизации',
  'live.authState.openForm': 'Открыть форму сохранения состояния авторизации',
  'live.authState.description':
    'Сохранить текущий сеанс браузера для этой цели: cookie, localStorage, IndexedDB и sessionStorage открытых вкладок.',
  'live.authState.target': 'Цель',
  'live.authState.name': 'Имя состояния авторизации',
  'live.authState.nameHint': 'Используйте строчные латинские буквы, цифры и дефисы.',
  'live.authState.nameInvalid': 'Имя состояния авторизации должно быть слагом в нижнем регистре.',
  'live.authState.savedForTarget': 'Сохранены для этой цели',
  'live.authState.noneSaved': 'Для этой цели нет сохранённых состояний авторизации.',
  'live.authState.willReplace': 'Существующее состояние авторизации будет заменено.',
  'live.authState.saveFailed':
    'Не удалось сохранить состояние авторизации «{{name}}» (цель: {{target}}).',
  'live.run.title': 'Запуск в реальном времени',
  'live.run.noRun': 'Запуск не выбран',
  'live.run.noRunDescription':
    'Выберите запуск теста, чтобы следить за выполнением в реальном времени',
  'live.run.cancel': 'Отмена',
  'live.run.cancelling': 'Отмена…',
  'live.run.cancelFailed': 'Не удалось отменить запуск',
  'live.run.viewRunDetail': 'открыть сведения о запуске',
  'live.run.ended': 'запуск завершён',
  'live.run.over': 'этот запуск завершён — откройте сведения о запуске',
  'live.run.metaUnavailable': 'сведения о запуске недоступны — на трансляцию это не влияет',
  'live.run.gapMarker_one':
    'пропущено событий: {{count}} (номера {{from}}–{{to}}) — см. сведения о запуске',
  'live.run.gapMarker_few':
    'пропущено событий: {{count}} (номера {{from}}–{{to}}) — см. сведения о запуске',
  'live.run.gapMarker_many':
    'пропущено событий: {{count}} (номера {{from}}–{{to}}) — см. сведения о запуске',
  'live.run.gapMarker_other':
    'пропущено событий: {{count}} (номера {{from}}–{{to}}) — см. сведения о запуске',
  'live.run.remoteProgress': 'Удалённая среда {{remote}}: {{message}}',
  'live.run.remoteProgressPercent': 'Удалённая среда {{remote}}: {{message}} {{percent}}',
  'live.run.remoteProgressNamed': '{{tests}} · {{line}}',
  'live.run.testFallback': 'тест {{number}}',
  'live.steps.empty': 'ожидание первого шага',
  'live.steps.memberFallback': 'тест набора {{number}}',
  'live.run.retry.suiteAtStep':
    'Тест «{{test}}» провален на шаге {{step}}. Повторный запуск набора, попытка {{attempt}} из {{total}}.',
  'live.run.retry.suite':
    'Тест «{{test}}» провален. Повторный запуск набора, попытка {{attempt}} из {{total}}.',
  'live.run.retry.testAtStep':
    'Тест «{{test}}» провален на шаге {{step}}. Повторный запуск теста, попытка {{attempt}} из {{total}}.',
  'live.run.retry.test':
    'Тест «{{test}}» провален. Повторный запуск теста, попытка {{attempt}} из {{total}}.',
  'live.run.attempts.viewingEarlier':
    'Показана попытка {{number}}. Попытка {{current}} выполняется и видна в предпросмотре.',
} satisfies Translation<typeof en>
