"""A quiet stand-in for an agent, run in tmux inside the disposable distro.

Its screen is "<name> <rows>x<columns>" and a prompt; typing is echoed by the
terminal itself. A line in /run/perf/<name> makes it act:
  burst <serial> <start epoch> <count> <per second> <keep last: 1 or 0>
  as <other name>
"""
import os, select, signal, sys, time

name = shown = sys.argv[1]
order = '/run/perf/' + name
tail = ''


def put(text):
    os.write(1, text.encode())


def draw(*_):
    size = os.get_terminal_size()
    put(f'\x1b[2J\x1b[H{shown} {size.lines}x{size.columns}\r\n{tail}$ ')


def burst(serial, start, count, rate, keep):
    global tail
    for n in range(1, int(count) + 1):
        time.sleep(max(0, float(start) + n / float(rate) - time.time()))
        put(f'{name} out {serial} {n} ' + 'x' * 60 + '\r\n')
    tail = f'done {serial} {count}\r\n' if keep == '1' else ''
    draw()
    with open(order + '.did', 'w') as f:
        f.write(f'{serial} {count}')


signal.signal(signal.SIGWINCH, draw)
draw()
seen = ''
while True:
    if select.select([0], [], [], 0.2)[0] and not os.read(0, 4096):
        break
    try:
        with open(order) as f:
            now = f.read().strip()
    except FileNotFoundError:
        continue
    if now and now != seen:
        seen = now
        verb, *rest = now.split()
        if verb == 'burst':
            burst(*rest)
        else:
            shown = rest[0]
            draw()
