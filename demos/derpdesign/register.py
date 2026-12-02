"""Register the DerpMessenger demo without altering the active desktop selection."""
import json, sys, subprocess, tempfile, socket, shutil
from pathlib import Path

support = Path(__file__).resolve().parent
root = support.parent.parent
session = ['--session', sys.argv[1]] if len(sys.argv) > 1 else []
if session:
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
else:
    port = 48792


def call(tool, params=None):
    with tempfile.NamedTemporaryFile(mode='w') as f:
        json.dump(params, f)
        f.flush()
        cmd = ['derpdesign', 'call', tool, *session] + (['--file', f.name] if params is not None else [])
        return json.loads(subprocess.check_output(cmd))


project = 'derpmessenger'
call(
    'project_update' if any(p['id'] == project for p in call('project_list')) else 'project_register',
    dict(
        id=project,
        name='DerpMessenger',
        sourceRoot=str(root),
        supportRoot=str(support),
        server=dict(
            command=[shutil.which('node') or 'node', str(support / 'serve.mjs'), str(port)],
            cwd=str(root),
            url=f'http://127.0.0.1:{port}',
            readyTimeoutMs=180000,
        ),
    ),
)

panes = [
    dict(
        id='studio',
        name='Telegram · Mission notebook',
        engine='ladybird',
        viewport=dict(width=1200, height=800, deviceScaleFactor='display'),
        position=dict(x=0, y=0),
        route='/studio',
        conditions=dict(room='Mission notebook, Telegram'),
    ),
    dict(
        id='rocket-details',
        name='Rocket.Chat · Details & Threads',
        engine='ladybird',
        viewport=dict(width=1200, height=800, deviceScaleFactor='display'),
        position=dict(x=1248, y=0),
        route='/studio',
        conditions=dict(room='product-team, Rocket.Chat', panel='details'),
    ),
    dict(
        id='media-albums',
        name='Telegram · Media albums',
        engine='ladybird',
        viewport=dict(width=1200, height=800, deviceScaleFactor='display'),
        position=dict(x=0, y=856),
        route='/studio',
        conditions=dict(room='Contact sheets, Telegram'),
    ),
    dict(
        id='mobile-chat',
        name='Mobile · 390×800',
        engine='ladybird',
        viewport=dict(width=390, height=800, deviceScaleFactor='display'),
        position=dict(x=1248, y=856),
        route='/studio',
        conditions=dict(room='product-team, Rocket.Chat'),
    ),
]

call(
    'demo_put',
    dict(
        id='derpmessenger-workspace',
        projectId=project,
        name='DerpMessenger',
        description='Telegram & Rocket.Chat workspace across rich messages, threads/details, media albums, and mobile.',
        panes=panes,
    ),
)

obsolete = {
    'derpmessenger-' + suffix
    for suffix in ('messages', 'navigation', 'composer', 'management', 'events', 'redesign')
}
for demo in call('demo_list'):
    if demo['projectId'] == project and demo['id'] in obsolete:
        call('demo_delete', {'id': demo['id']})
