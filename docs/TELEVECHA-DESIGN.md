# Возможности TeleVecha в общем мессенджере

Срез основан на интерфейсе TelegramTransport, моделях сообщений, каталогах UI и e2e TeleVecha и порта Effect UI. Список ниже включает все 136 методов транспортного интерфейса. Необязательные методы зависят от транспорта и прав учётной записи.

| Область | Как она выглядит в общем клиенте |
| --- | --- |
| Вход, аккаунт и синхронизация | Телефон, код, пароль, QR, авторизация и восстановление пропущенных событий. У Rocket.Chat отдельная сессия и курсор. Аккаунты и очередь отправки доступны через общий сервер DerpMessenger. |
| История и поиск бесед | Общий список и поиск по двум источникам. Ключ разговора содержит источник. Комментарии канала и ответы в треде открываются рядом с исходным сообщением. |
| Участники и управление | Панель комнаты объединяет участников, заявки и журнал. Повышение прав, смена владельца и обновление группы требуют отдельных команд провайдера. |
| Избранное Telegram | Нативное «Избранное» Telegram поддерживает группировку по исходным беседам и теги. В макете звезда сохраняет сообщение локально в конкретной беседе. |
| Создание бесед, ссылки и заявки | Настройки и ссылки привязаны к комнате. В панели управления можно принять или отклонить заявку, создать и отозвать локальное демонстрационное приглашение, увидеть запись в журнале. |
| Папки, форумы и приглашения в папку | Папка проекта объединяет комнаты разных источников. Темы имеют отдельный выбор и историю внутри форума Telegram. Ссылки Telegram на целую папку относятся только к Telegram. |
| Уведомления, прочтение и общие материалы | Единая точка входа в поиск и вложения. Прочтение истории, просмотр медиа, прочтение упоминания и реакция остаются разными командами. Закрепления доступны в сведениях. |
| Контакты, комната и её состояние | Уведомления, архив и папка доступны в сведениях. Контакт, блокировка, индикатор набора, непрочитанное и закрепление беседы требуют учёта возможностей каждой сети. |
| Интерактивные сообщения и передача файлов | Опрос, голос, файл, альбом, видеокружок и карточка контакта имеют свои представления. Медиа открываются из ленты и вложений. Формы и кнопки ботов ограничены возможностями источника. |
| Оформление | Светлая и тёмная палитры DerpEcosystem. Обои в альбоме реально открываются в просмотрщике. Настройки обоев отдельной беседы Telegram можно хранить рядом с её идентификатором. |
| Стикеры, эмодзи и GIF | Стикер и анимация отображаются отдельно от файла. Избранные наборы, поиск GIF, TGS и пользовательские эмодзи принадлежат Telegram. |
| Боты, Mini Apps и команды | В Telegram предусмотрены клавиатуры, команда, виджет и Mini App. В Rocket.Chat карточки Apps используют собственную разметку и действия. Демо исполняет локальные действия карточек. |
| Приватность и устройства | Экран аккаунтов показывает приватность времени чтения и завершение демонстрационного сеанса Telegram. Область действия всегда видна в заголовке раздела. |
| Голоса, реакции и действия над сообщением | Голосование, реакция, ответ, сохранение, закрепление, правка, удаление и пересылка. Пересылка выбирает адресата того же источника. Голоса и квитанции чтения в полной версии зависят от прав. |

## Сообщения и источники

Telegram. Текст с форматированием, цитата, пересылка, ссылка, богатый документ, контакт, опрос и викторина, клавиатура бота, Mini App, виджет, альбом и семь вариантов TelegramMedia. Состояния включают скрытый текст, локальную очередь, редактирование, удаление, закрепление и неподдерживаемое вложение. Все 16 вариантов TelegramServiceMessageKind вынесены в журнал.

Rocket.Chat. Основной клиент получает комнаты, личные беседы и историю от локального сервера Rocket.Chat. Набор сообщений определяется данными подключённого аккаунта.

Демо DerpDesign открывает общий клиент Effect UI с теми же компонентами, что и приложение. В начальном чате Mission notebook доступны опрос, материалы миссии и виджет. Список включает пять медиачатов из TeleVecha, Studio Helper, форум и комнаты локального Rocket.Chat. Кнопки и команды Studio Helper работают через тестовый транспорт Telegram.

Демо регистрируется командой `python3 demos/derpdesign/register.py` под идентификатором `derpmessenger-workspace`. Для отдельного headless-хоста передайте путь сессии вторым аргументом команды. При запуске создаётся временная база рабочего пространства. Тестовые чаты Telegram живут в процессе демо, а сообщения в комнатах Rocket.Chat сохраняются на локальном стенде 127.0.0.1:4287. Стенд нужно предварительно заполнить через local-chat/seed.py.

## Полный перечень операций

Группы соответствуют порядку объявления в src/telegram/types.ts.

### Вход, аккаунт и синхронизация

`watchQrLogin`, `connect`, `disconnect`, `logOut`, `isAuthorized`, `getAuthorizedAccountId`, `requestCode`, `submitCode`, `submitPassword`, `getCurrentState`, `getDifference`, `getChannelDifference`.

### История и поиск бесед

`getDialogs`, `getDialog`, `resolveUsername`, `getDiscussion`, `getReplies`, `searchPeers`, `getHistory`, `getHistoryAround`.

### Участники и управление

`getManagedParticipants`, `addChatMember`, `editChatParticipant`, `getAdminLog`, `upgradeChat`.

### Избранное Telegram

`getSavedMessagesInfo`, `getSavedDialogs`, `getSavedHistory`, `getSavedTags`, `renameSavedTag`, `pinSavedDialog`, `setSavedMessageTags`.

### Создание бесед, ссылки и заявки

`getChatManagement`, `setChatSetting`, `getChatInviteLinks`, `exportChatInviteLink`, `editChatInviteLink`, `revokeChatInviteLink`, `deleteChatInviteLink`, `getJoinRequests`, `resolveJoinRequest`, `resolveAllJoinRequests`, `checkChatInvite`, `joinChatInvite`, `createChat`.

### Папки, форумы и приглашения в папку

`getChatFolders`, `saveChatFolder`, `deleteChatFolder`, `reorderChatFolders`, `deleteForumTopic`, `getForumTopic`, `getForumTopics`, `createForumTopic`, `editForumTopic`, `pinForumTopic`, `readForumTopic`, `getFolderUpdates`, `joinFolderUpdates`, `getFolderLinks`, `exportFolderLink`, `deleteFolderLink`, `checkFolderInvite`, `joinFolderInvite`.

### Уведомления, прочтение и общие материалы

`getUnreadNotifications`, `readAllNotifications`, `readHistory`, `readMessageContents`, `getReadOutboxMaxId`, `getSharedMediaCounts`, `getSharedMedia`, `searchMessages`, `getPinnedMessages`.

### Контакты, комната и её состояние

`getUserDetails`, `updateContact`, `deleteContact`, `getGroupMembers`, `setUnreadMark`, `setMuted`, `setBlocked`, `setPinnedDialog`, `setArchived`, `deleteDialog`, `setPinnedMessage`, `setTyping`.

### Интерактивные сообщения и передача файлов

`queryWidget`, `stopLiveDraft`, `updatePoll`, `sendPoll`, `sendContact`, `sendText`, `sendFile`, `sendAlbum`, `downloadMedia`, `downloadAvatar`.

### Оформление

`getThemes`, `getWallpapers`, `getChatAppearance`, `downloadWallpaper`.

### Стикеры, эмодзи и GIF

`searchStickers`, `getRecentStickers`, `getFavoriteStickers`, `setStickerFavorite`, `getStickerPacks`, `getStickerPack`, `searchStickerPacks`, `setStickerPackInstalled`, `getSavedGifs`, `searchGifs`, `downloadSticker`, `downloadCustomEmoji`.

### Боты, Mini Apps и команды

`getBotApp`, `requestWebApp`, `prolongWebApp`, `sendWebAppData`, `invokeWebAppMethod`, `getBotCommands`, `startBot`, `answerBotCallback`, `requestUrlAuth`, `acceptUrlAuth`, `sendSticker`.

### Приватность и устройства

`getPrivacy`, `setPrivacy`, `getReadTimePrivacy`, `setReadTimePrivacy`, `getActiveSessions`, `terminateSession`, `setSessionTtl`.

### Голоса, реакции и действия над сообщением

`getPollVotes`, `getMessageReadReceipts`, `getReactionPeople`, `setReaction`, `deleteMessages`, `editMessage`, `forwardMessages`, `forwardMessage`.

## Поведение вне транспортного интерфейса

По модулям src/ui, src/telegram/core и сценариям e2e также учтены следующие возможности.

| Область | Поведение TeleVecha | Решение для двух сетей |
| --- | --- | --- |
| Композер | Черновики на беседу, упоминания, выбор отправителя, предпросмотр, редактор изображения, голос, альбом с подписью, прогресс и отмена | Черновик и получатель привязаны к комнате или ветке. Доступные способы отправки определяет адаптер. |
| История | Виртуализация, позиция чтения, история вокруг сообщения, переход к оригиналу, комментарии и миграция групп | Один экран с независимыми курсорами источников. Поиск открывает сообщение в нужном разговоре. |
| Загрузка | Потоковое видео, диапазоны, кэш файлов, аватаров и метаданных, обработка ошибок, восстановление из кэша | Просмотрщик общий. Ключи кэша содержат аккаунт, сервер и идентификатор ресурса. |
| Доставка | Постоянная очередь исходящих, выбор лидера вкладок, повтор и восстановление соединения, обновление порядка и ревизий | Очередь показывается рядом с исходящим. Отправляющий адаптер отвечает за дедупликацию. |
| Боты | Запрос подтверждения URL и доступа, live draft, клавиатура, песочница виджета, Mini App, завершение активности | Просмотр, согласие и выполнение команды имеют разные состояния. |
| Права и приватность | Модерация, журнал, приглашения, запросы, исключения, устройства и отчёты о прочтении | Контроль по аккаунту и комнате. Наличие API в схеме само по себе не даёт разрешения. |

## Дизайн-референсы

В каталоге DerpDesign эталонный проект называется `derpecosystem`. Демо `desktop-laptop` показывает рабочий стол, а `shell-interfaces`, панель `open`, запускает действующий диалог выбора файла. Выбор адресата пересылки следует его структуре: заголовок, поиск по списку, выбранная строка, отмена и подтверждение. Отдельные поверхности заголовка и списка используют `--pref-panel` и `--pref-bg` из подключённого stylesheet DerpEcosystem. Реализацию медиаклиента, которую используют эти демо, фиксирует `scripts/prepare.ts` в DerpEcosystem, checkout находится в `vendor/derp-media-server`.

DerpEcosystem задаёт панели, размеры контролов, Inter, контраст фокуса, светлую и тёмную тему. В derp-media-server использованы горизонтальные переключатели разделов, плотность списков, отдельная поверхность для контекстных действий и медиапросмотр. Обои и шрифты демо взяты из DerpEcosystem.

Разборы Diego Haz, на которые ссылается сам DerpEcosystem: [вкладки с прокруткой](https://x.com/diegohaz/status/2122396486835020227), [анатомия вкладки](https://x.com/diegohaz/status/2122014119511703753), [поля формы](https://x.com/diegohaz/status/2116348857781260557), [иерархия списка](https://x.com/diegohaz/status/2121266830912479614). В демо вся строка беседы является одной кнопкой, активный раздел связан с содержимым, фокус виден, подвижность подсветки учитывает reduced motion.
