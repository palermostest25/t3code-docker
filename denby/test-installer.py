import os
import pathlib
import shutil
import subprocess
import tempfile

repo = pathlib.Path(__file__).resolve().parent
mock = r'''#!/usr/bin/env bash
set -eu
name=${0##*/}
printf '%s %s\n' "$name" "$*" >> "$TRACE"
case "$name" in
  id) echo 1000 ;;
  getent) printf 't3dev:x:1000:1000::%s:/bin/bash\n' "$OLD_HOME" ;;
  install)
    if [[ $* == *' -o '* ]]; then mkdir -p "${@: -1}"
    else /usr/bin/install "$@"
    fi ;;
  runuser) shift 3; exec "$@" ;;
  systemctl)
    scope=system
    if [[ $1 == --user ]]; then scope=user; shift; fi
    case "$1" in
      show) if [[ $2 == -p && $3 == User ]]; then echo t3dev; fi ;;
      is-active) [[ $scope == "$STOCK_SCOPE" ]] ;;
      is-enabled) echo enabled ;;
      cat) echo fixture ;;
    esac ;;
  curl)
    if [[ $* == *'127.0.0.1:80/'* ]]; then echo "${FINAL_STATUS:-401}"
    elif [[ $* == *'127.0.0.1:18080/'* ]]; then echo 401
    fi ;;
  docker)
    case "$*" in
      'image inspect'*) printf 'ghcr.io/palermostest25/t3code-docker@sha256:%064d\n' "${DIGEST:-1}" ;;
      *' exec '*) echo 'Verified native session fixture' ;;
    esac ;;
  rsync)
    if [[ -x /usr/bin/rsync ]]; then exec /usr/bin/rsync "$@"; fi
    if [[ $* == *--dry-run* ]]; then echo 'Total file size: 1,000 bytes'; exit; fi
    cp -a "${@: -2:1}" "${@: -1}" ;;
  df) printf 'Avail\n%s\n' "${DF_AVAIL:-999999999}" ;;
  tar)
    if [[ $1 == -tzf ]]; then /usr/bin/tar -tzf "$2"
    else /usr/bin/tar -czf "$8" -C "$6" "$9"
    fi ;;
esac
'''
for expected, status, scope, optional_dirs in [
    ('installed', '401', 'system', True),
    ('rolled-back', '500', 'system', True),
    ('installed', '401', 'user', False),
    ('rolled-back', '500', 'user', False),
]:
    with tempfile.TemporaryDirectory() as tmp:
        base = pathlib.Path(tmp).resolve()
        src = base / 'src'
        fake_bin = base / 'bin'
        old_home = base / 'homes/t3dev'
        root = base / 'deployment'
        fake_bin.mkdir()
        shutil.copytree(repo, src)
        public = repo.parent / 'access'
        if not (public / 'docker.sh').is_file():
            public = repo / 'public'
        (base / 'access').mkdir()
        shutil.copy(public / 'docker.sh', base / 'access/docker.sh')
        (old_home / '.t3').mkdir(parents=True)
        (old_home / '.t3/state.sqlite').write_text('stock-state')
        if optional_dirs:
            for folder in ('projects', 'worktrees'):
                (old_home / folder).mkdir()
            (old_home / 'worktrees/pending').write_text('uncommitted')
        release = base / 'os-release'
        release.write_text('ID=debian\nVERSION_CODENAME=bookworm\n')
        original = (src / 'install.sh').read_text()
        patched = (original.replace('root=/opt/denby-t3', f'root={root}')
                   .replace('old_home=/home/t3dev', f'old_home={old_home}')
                   .replace('[[ $EUID == 0 ]] || fail', '[[ 1 == 1 ]] || fail')
                   .replace('source /etc/os-release', f'source {release}')
                   .replace('</dev/tty', '')
                   .replace('-C /home', f'-C {old_home.parent}'))
        (src / 'install.sh').write_text(patched)
        names = ['apt-get', 'curl', 'df', 'docker', 'flock', 'getent', 'id', 'install', 'rsync',
                 'runuser', 'sleep', 'systemctl', 'tar']
        for name in names:
            stub = fake_bin / name
            stub.write_text(mock)
            stub.chmod(0o755)
        env = {**os.environ, 'PATH': f'{fake_bin}:' + os.environ['PATH'],
               'OLD_HOME': str(old_home), 'TRACE': str(base / 'trace'),
               'FINAL_STATUS': status, 'STOCK_SCOPE': scope}
        res = subprocess.run(['bash', str(src / 'install.sh')], input='testteam\n' + 'a' * 64 + '\nowner@example.com\n',
                             text=True, capture_output=True, env=env)
        assert (root / 'migration-state').read_text().strip() == expected, (res.stdout, res.stderr)
        assert (res.returncode == 0) == (expected == 'installed'), res
        if optional_dirs:
            assert (old_home / 'worktrees/pending').read_text() == 'uncommitted'
            assert (root / 'home/worktrees/pending').read_text() == 'uncommitted'
        else:
            for folder in ('projects', 'worktrees'):
                assert not (old_home / folder).exists()
                assert (root / 'home' / folder).is_dir()
        assert list(root.glob('stock-backup-*/t3dev.tar.gz'))
        trace = (base / 'trace').read_text()
        ctl = 'systemctl --user' if scope == 'user' else 'systemctl'
        assert trace.index('docker run --rm') < trace.index(f'{ctl} stop t3code.service')
        if expected == 'installed':
            assert 'T3_PORT=80' in (root / '.env').read_text()
            # An image update from the checkout pins the fork's newest browser
            # image, snapshots the home and refreshes the deployed script.
            (root / 'install.sh').write_text('stale')
            (root / 'home/projects/repo').mkdir(parents=True)
            (root / 'home/projects/repo/main.go').write_text('code')
            # Too little space stops before anything is pulled or stopped.
            mark = len((base / 'trace').read_text())
            low = subprocess.run(['bash', str(src / 'install.sh'), 'update-image'], text=True,
                                 env={**env, 'DIGEST': '2', 'DF_AVAIL': '1000'}, capture_output=True)
            assert low.returncode != 0 and 'Nothing was changed' in low.stderr, low
            assert 'docker' not in (base / 'trace').read_text()[mark:], low
            # A failed check restores the state snapshot but keeps newer project work.
            (root / 'home/.t3/marker').write_text('before')
            bad = subprocess.run(['bash', str(src / 'install.sh'), 'update-image'], text=True,
                                 env={**env, 'DIGEST': '3', 'FINAL_STATUS': '500'}, capture_output=True)
            assert bad.returncode != 0, bad
            assert f'@sha256:{1:064d}' in (root / '.env').read_text()
            assert list(root.glob('image-failed-*')) and not (root / 'image-upgrade').exists()
            assert (root / 'home/projects/repo/main.go').read_text() == 'code'
            assert (root / 'home/.t3/marker').read_text() == 'before'
            up = subprocess.run(['bash', str(src / 'install.sh'), 'update-image'], text=True,
                                env={**env, 'DIGEST': '2'}, capture_output=True)
            assert up.returncode == 0, up
            assert f'T3_IMAGE=ghcr.io/palermostest25/t3code-docker@sha256:{2:064d}' in (root / '.env').read_text()
            assert 'docker pull ghcr.io/palermostest25/t3code-docker:browser' in (base / 'trace').read_text()
            assert not (root / 'image-upgrade').exists() and list(root.glob('image-backup-*/snapshot/.t3'))
            assert not list(root.glob('image-backup-*/snapshot/projects'))
            assert (root / 'home/projects/repo/main.go').read_text() == 'code'
            assert (root / 'install.sh').read_text() == (src / 'install.sh').read_text()
            again = subprocess.run(['bash', str(root / 'install.sh'), 'update-image', '0.28.17'], text=True,
                                   env={**env, 'DIGEST': '2'}, capture_output=True)
            assert again.returncode == 0 and 'already active' in again.stdout, again
            ans = subprocess.run(['bash', str(root / 'install.sh'), 'rollback'], text=True, env=env, capture_output=True)
            assert ans.returncode == 0, ans
            trace = (base / 'trace').read_text()
        assert trace.rindex(' down') < trace.rindex(f'{ctl} start t3code.service')
        print(f'PASS: simulated {expected} cutover with {scope} service and optional directories={optional_dirs}')
