import os
import pathlib
import shutil
import subprocess
import tempfile

source_dir = pathlib.Path(__file__).resolve().parent
proxy_source = source_dir.parent / 'denby/access.mjs'
if not proxy_source.exists():
    proxy_source = source_dir.parent / 'access.mjs'

with tempfile.TemporaryDirectory() as tmp:
    base = pathlib.Path(tmp)
    access = base / 'checkout/access'
    proxy = base / 'checkout/denby'
    proxy.mkdir(parents=True)
    shutil.copytree(source_dir, access)
    shutil.copy(proxy_source, proxy / 'access.mjs')
    source = access / 'install.sh'
    source.write_text(source.read_text().replace('[[ $EUID == 0 ]]', '[[ 1 == 1 ]]'))
    mock_dir = base / 'bin'
    mock_dir.mkdir()
    mocks = {
        'flock': 'exit 0',
        'docker': 'printf "%s\\n" "$*" >> "$TRACE"',
        'curl': 'if [[ "$*" == *127.0.0.1:8080* ]]; then echo 401; fi',
        'install': 'if [[ "$*" == *" -o "* ]]; then mkdir -p "${@: -1}"; else /usr/bin/install "$@"; fi',
    }
    for name, body in mocks.items():
        path = mock_dir / name
        path.write_text('#!/bin/bash\n' + body + '\n')
        path.chmod(0o755)

    destination = base / 'deployment'
    env = dict(os.environ, PATH=str(mock_dir) + ':' + os.environ['PATH'], TRACE=str(base / 'trace'),
               T3_ACCESS_INSTALL_DIR=str(destination), T3_DOMAIN='Tools.Example.COM',
               ACCESS_TEAM='testteam', ACCESS_AUD='a' * 64, ACCESS_EMAILS='owner@example.com')
    result = subprocess.run(['bash', str(source)], env=env, text=True, capture_output=True)
    assert result.returncode == 0, result.stderr
    config = destination / '.env'
    original = config.read_text()
    lines = dict(line.split('=', 1) for line in original.splitlines())
    assert lines['T3_DOMAIN'] == 'tools.example.com'
    assert lines['T3_BIND'] == '127.0.0.1' and lines['T3_PORT'] == '8080'
    trace = (base / 'trace').read_text()
    assert 'up -d' in trace and 'SELF_TEST=1' in trace

    again = subprocess.run(['bash', str(source)], env=env, text=True, capture_output=True)
    assert again.returncode != 0 and 'already exists' in again.stderr
    assert config.read_text() == original
    assert (destination / 'workspace').is_dir()
    print('PASS: fresh installation with a custom hostname and safe re-run behavior')
