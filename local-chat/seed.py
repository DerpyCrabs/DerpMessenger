"""Populate the local Rocket.Chat fixture. Safe to rerun on this workspace."""
import json
import time
from pathlib import Path
from urllib import request, error, parse

BASE = 'http://127.0.0.1:4287/api/v1/'
config = dict(line.split('=', 1) for line in Path(__file__).with_name('.env').read_text().splitlines())


def api(path, auth=None, body=None, **query):
    headers = {'Content-Type': 'application/json', **(auth or {})}
    url = BASE + path + ('?' + parse.urlencode(query) if query else '')
    req = request.Request(url, headers=headers, data=json.dumps(body).encode() if body is not None else None)
    for attempt in range(4):
        try:
            with request.urlopen(req, timeout=30) as res:
                return json.load(res)
        except error.HTTPError as exc:
            if exc.code == 429 and attempt < 3:
                reset = float(exc.headers.get("x-ratelimit-reset", 0)) / 1000
                time.sleep(max(2, min(65, reset - time.time() + 1)))
                continue
            detail = json.load(exc)
            raise RuntimeError(f'{path}: {exc.code} {detail.get("errorType", detail.get("error", ""))}') from None


def login(user, password):
    data = api('login', body={'user': user, 'password': password})['data']
    return {'X-User-Id': data['userId'], 'X-Auth-Token': data['authToken']}


admin = login('sandbox-admin', config['ADMIN_PASS'])
users = {}
existing = {u['username'] for u in api('users.list', admin)['users'] if 'username' in u}
for username, name in [('demo', 'Демо Сотрудник'), ('vera', 'Вера Тестова'), ('lev', 'Лев Примеров'), ('mira', 'Мира Образцова')]:
    if username not in existing:
        api('users.create', admin, dict(username=username, name=name, email=username+'@example.test',
            password=config['DEMO_PASS'], verified=True, joinDefaultChannels=True))
    users[username] = login(username, config['DEMO_PASS'])


def message(rid, user, text, key, parent=None):
    mid = 'derpfixture' + key
    msg = dict(_id=mid, rid=rid, msg=text)
    if parent:
        msg['tmid'] = parent
    try:
        api('chat.getMessage', users[user], msgId=mid)
    except RuntimeError as exc:
        if '400' not in str(exc) and '404' not in str(exc): raise
        api('chat.sendMessage', users[user], {'message': msg})
    return mid


fixtures = [
 ('channels','product-team','Планируем следующую итерацию. Какие сценарии проверить?', 'Проверю список комнат и поиск.'),
 ('channels','release-notes','Тестовая сборка готова к проверке.', 'Вход и загрузка списка работают.'),
 ('channels','support-desk','После возврата из офлайна пропали счётчики.', 'Добавила шаги воспроизведения в ветку.'),
 ('groups','deal-operations','Коллеги, посмотрите черновик карточки учебной сделки.', 'Проверил обязательные поля.'),
 ('groups','pilot-ai','Начинаем пилот помощника на синтетических данных.', 'Подготовила примеры запросов.'),
]
for i,(kind,name,topic,reply) in enumerate(fixtures):
    rooms = api(kind+'.list', admin)['channels' if kind=='channels' else 'groups']
    room = next((r for r in rooms if r['name']==name), None)
    if not room:
        room = api(kind+'.create', admin, {'name':name,'members':list(users)})['channel' if kind=='channels' else 'group']
    rid = room['_id']
    root = message(rid,'vera',topic,str(i)+'a')
    message(rid,'lev',reply,str(i)+'b',root)
    message(rid,'mira','@demo посмотри, пожалуйста, когда будет время.',str(i)+'c')
    message(rid,'demo','Спасибо! Возьму в работу.',str(i)+'d')
    api('chat.react', users['demo'], {'messageId':root,'emoji':':thumbsup:','shouldReact':True})
    if i==1:
        api('chat.pinMessage', admin, {'messageId':root})
for i,peer in enumerate(['vera','lev']):
    rid = api('dm.create',users['demo'],{'username':peer})['room']['_id']
    message(rid,'demo','Привет! Это тест личных сообщений.',str(i)+'dm1')
    message(rid,peer,'Привет! Сообщение дошло.',str(i)+'dm2')
print('Готово:', len(api('subscriptions.get',users['demo'])['update']), 'подписок у demo')
