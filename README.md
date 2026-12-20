# DerpMessenger

Единое локальное рабочее пространство для Telegram и Rocket.Chat. Интерфейс написан на EffectWeb. Сервер хранит аккаунты, обслуживает запросы UI и принимает вызовы MCP через Unix-сокет того же рабочего пространства.

## Локальный запуск

Для разработки нужны Node.js 24.11+ из ветки 24 или Node.js 26+ и Vite+ CLI (`vp`). Рядом с DerpMessenger нужен каталог DerpUI. Пакеты effectweb и @effectweb/compiler версии 0.18.0 устанавливаются из npm. Из корня проекта установите зависимости и соберите Telegram transport.

```sh
vp install --frozen-lockfile
(cd telegram && vp install --frozen-lockfile)
vp run build:telegram
DERP_SANDBOX=1 vp dev
```

Откройте [локальное приложение](http://127.0.0.1:4288/). В режиме sandbox сервер подключается к Rocket.Chat на порту 4287. Данные для тестового входа задаются при начальной настройке [локального Rocket.Chat](local-chat/). Для входа в Telegram передайте серверному процессу переменные окружения `TELEGRAM_API_ID` и `TELEGRAM_API_HASH` собственного Telegram-приложения.

Для запуска собранного интерфейса выполните `vp build`, затем `DERP_SANDBOX=1 vp run start`. Vite и собранный сервер используют одинаковые маршруты API. Для проверки используйте один процесс на каталог данных.

## Linux и Wayland

Для нативного клиента нужен соседний checkout DerpL с собранным `bin/derp`. В сеансе Wayland с Vulkan запустите `./linux/run` из корня DerpMessenger. Скрипт собирает таблицу эмодзи и релизную версию клиента на Rune. После сборки можно запускать `linux/target/messenger` из каталога `linux` командой `./target/messenger`.

Клиент подключается к уже запущенному серверу на 127.0.0.1, по умолчанию на порту 4288. Для другого порта задайте `DERP_PORT`. Выбор файлов использует XDG Desktop Portal с установленным провайдером FileChooser. Для медиа нужен GStreamer с декодерами, для анимированных стикеров TGS нужна `libtlottie.so`, для QR-кода нужна `libqrencode.so.4`. В Arch Linux последние две библиотеки входят в пакеты `tlottie` и `qrencode`.

## Демо в DerpDesign

Единственное демо проекта называется **DerpMessenger**. Чтобы зарегистрировать его в запущенном DerpDesign, выполните `python3 demos/derpdesign/register.py`. Откройте панель **DerpMessenger** в этом проекте. Она запускает основной клиент на маршруте `/studio` с отдельной временной базой, тестовым транспортом Telegram и аккаунтом локального Rocket.Chat на порту 4287. Сообщения, отправленные в комнаты Rocket.Chat из демо, появляются в этих комнатах локального сервера.

## Рабочее пространство и MCP

Сервер слушает 127.0.0.1 и рассчитан на одного локального пользователя ОС. Любой процесс с доступом к приватному сокету этого пользователя может читать и отправлять сообщения от подключённых аккаунтов. Файлы сессий дают доступ к аккаунтам. Храните каталог данных на закрытом пользовательском томе.

Для MCP-клиента укажите команду `node`, аргумент с абсолютным путём к `server/mcp.mjs` и то же окружение выбора рабочего пространства, что у запущенного приложения. Для sandbox достаточно `DERP_SANDBOX=1`. Параметр `DERP_DATA_DIR` задаёт отдельный каталог для рабочих данных и сокета. Без переопределения данные находятся в `$XDG_DATA_HOME/derpmessenger` или `~/.local/share/derpmessenger`, в подкаталоге `sandbox` или `workspace`.

Клиент MCP получает идентификаторы аккаунтов и чатов через `list_accounts` и `list_chats`. Для повторной отправки после потери ответа передайте прежний `requestId` в `send_message`. Повторный запрос с тем же ключом в том же чате должен содержать прежний текст и тот же идентификатор ветки. Сервер сохраняет это соответствие после перезапуска. Для доставки после перезапуска или восстановления связи используйте `queue_message`. Размер multipart-загрузки ограничен 64 МиБ по умолчанию, предел в байтах задаёт `DERP_UPLOAD_BYTES`. Инструмент `read_attachment` принимает идентификаторы чата и сообщения, необязательный `fileId` и диапазон байтов. Он возвращает содержимое диапазона в Base64 и заголовок `Content-Range`, если провайдер его передал. При чтении следующей страницы истории передайте курсор из предыдущего ответа. Настройки и правила папок доступны через тот же сервер из UI и MCP.

## Проверки

- `vp run test` запускает проверки рабочего пространства и адаптера Rocket.Chat.
- `vp run test:mixed` подключает настоящий локальный Rocket.Chat и тестовый транспорт Telegram к одному рабочему пространству и проверяет общую папку, адресацию и отправку через MCP.
- `vp run test:ui:mixed` открывает общую папку в основном клиенте и проверяет обе истории сообщений через локальный Rocket.Chat и тестовый транспорт Telegram.
- `vp run test:ui:telegram` проверяет основной интерфейс с тестовым транспортом Telegram, включая QR, форум, кнопку бота, стикер и опрос.
- `vp run test:components` проверяет компоненты рабочего пространства, Telegram, Rocket.Chat и редактора вложений.
- `vp run test:ui` собирает основной клиент и проверяет его в headless Ladybird при ширине 1200 и 390 px. Нужны работающий локальный Rocket.Chat на 4287 с тестовыми аккаунтами, команда `derpdesign` и checkout DerpDesign (`DERPDESIGN_ROOT` или `~/Projects/DerpDesign`). Каждому размеру выделены отдельная временная база и приватная комната. При ошибке взаимодействия тест печатает путь к PNG.
- `vp run test:rocket` включает интеграции с локальным Rocket.Chat и его тестовыми аккаунтами.
- `vp run test:telegram-server` проверяет новый Telegram transport с контролируемым MTProto-клиентом.
- `vp run test:telegram` запускает тесты перенесённых модулей Telegram и проверку Telegram в основном интерфейсе DerpMessenger.

[Контракт Rocket.Chat и каталог операций](docs/MESSENGER-API.md) · [Версия и происхождение TeleVecha](telegram/UPSTREAM.md)

Для обработки голосовых и круглых видеосообщений Telegram в `PATH` сервера должны быть доступны `ffmpeg` и `ffprobe`.

## Транскрибация голосовых сообщений Telegram

Локальная транскрибация голосовых сообщений работает через `faster-whisper` с моделью `deepdml/faster-whisper-large-v3-turbo-ct2` (~1.4 ГБ VRAM в режиме CUDA `int8_float16`, автоматический fallback на CPU `int8`). Модель загружается лениво при первом запросе и выгружается после 5 минут простоя.

Для установки окружения:

```sh
uv venv --python 3.12 .venv-asr
uv pip install --python .venv-asr/bin/python faster-whisper nvidia-cublas-cu12 nvidia-cudnn-cu12
```

Переменные окружения (необязательно): `DERP_TRANSCRIBE_PYTHON`, `DERP_TRANSCRIBE_MODEL`, `DERP_TRANSCRIBE_DEVICE` (`auto`/`cuda`/`cpu`), `DERP_TRANSCRIBE_COMPUTE_TYPE`, `DERP_TRANSCRIBE_LANGUAGE`, `DERP_TRANSCRIBE_IDLE_MS`.

## Локальный поиск стикеров Telegram

Для Linux с NVIDIA CUDA, Tesseract и Python 3.12. Без `DERP_STICKER_MODELS` остаётся обычный поиск Telegram. Для включения установите окружение из корня проекта и задайте серверу абсолютный путь к моделям.

```sh
uv venv --python 3.12 .venv-stickers
uv pip install --python .venv-stickers/bin/python --index https://download.pytorch.org/whl/cu128 --index-strategy unsafe-best-match torch==2.10.0+cu128 torchvision==0.25.0+cu128
uv pip install --python .venv-stickers/bin/python -r scripts/sticker-search/requirements.txt
export DERP_STICKER_MODELS=/mnt/data/DerpMessenger/models
```

В каталоге моделей нужны три подкаталога.

- `qwen/` содержит веса, токенизатор, шаблон и конфигурации `Qwen/Qwen3-VL-Embedding-2B` из ревизии `9f2f7e710d6d81056aa5c0a4f04764fec6bb7bda`.
- `wd/` содержит `model.onnx` и `selected_tags.csv` из `SmilingWolf/wd-eva02-large-tagger-v3`, ревизия `b25b82a03f7282e41aa2f257a52c7583b710bd1c`.
- `tessdata/` содержит `rus.traineddata` и `eng.traineddata` для Tesseract.

После перезапуска сервер обходит установленные наборы и сохраняет векторы, теги и распознанный текст в таблице `sticker_embeddings` в `transport.sqlite` каждого аккаунта. Режим Mine ищет локально, в том числе по фильтру `nsfw` или `18+`. Рейтинг определяет модель, возможны ошибки. При выборе Telegram или Packs запрос уходит в Telegram.

Перед загрузкой моделей и каждой операцией проверяется расчётный остаток CPU, GPU, RAM и VRAM. При остатке меньше 10% обработчик выгружает модели, очередь ждёт 30 секунд. Это оценка нагрузки, кратковременные пики возможны. Свободное место на диске в проверку не входит.
