"""More quiet stand-ins, beside pair-agent.py, which stays exactly as it is.

  pair-kinds.py <name> <kind> [<log>]
    marked  redraws at once, inside DEC 2026 marks
    wrap    redraws at once, with a line left to wrap by itself
    stages  draws half the screen, is silent for 300 ms, draws the rest
    spin    redraws at once, then turns one character 20 times a second, for ever
    deaf    never redraws
    blank   clears the screen, is silent for 400 ms, then draws the text

The first line is "<name> <rows>x<columns>", the last line of a finished screen
"end <rows>x<columns>" and a prompt. The program echoes what is typed. With <log> it notes the
time, the pane size and the bytes of everything it reads: tests type made-up words only.
"""
import os, select, signal, sys, time, tty

name, kind = sys.argv[1:3]
log = sys.argv[3] if len(sys.argv) > 3 else None
typed = ''


def put(text):
    os.write(1, text.encode())


def draw():
    size = os.get_terminal_size()
    now = f'{size.lines}x{size.columns}'
    head, tail = f'\x1b[2J\x1b[H{name} {now}\r\n', f'end {now}\r\n$ {typed}'
    if kind == 'marked':
        put('\x1b[?2026h' + head + tail + '\x1b[?2026l')
    elif kind == 'wrap':
        put(head + 'w' * (size.columns * 5 // 2) + '\r\n' + tail)
    elif kind == 'stages':
        put(head + 'part one\r\n')
        time.sleep(0.3)
        put('part two\r\n' + tail)
    elif kind == 'blank':
        put('\x1b[2J\x1b[H')
        time.sleep(0.4)
        put(head + tail)
    else:
        put(head + tail)


tty.setraw(0)
resized, wake = os.pipe()
os.set_blocking(wake, False)
signal.set_wakeup_fd(wake)
signal.signal(signal.SIGWINCH, lambda *_: None)
draw()
turn = 0
while True:
    ready = select.select([0, resized], [], [], 0.05 if kind == 'spin' else None)[0]
    if resized in ready:
        os.read(resized, 64)
        if kind != 'deaf':
            draw()
    if 0 in ready:
        data = os.read(0, 4096)
        if not data:
            break
        if log:
            size = os.get_terminal_size()
            with open(log, 'a') as f:
                f.write(f'{time.time():.3f} {size.lines}x{size.columns} {data.hex()}\n')
        typed += data.decode('latin1')
        put(data.decode('latin1'))
    if kind == 'spin':
        turn += 1
        put(f'\x1b7\x1b[{os.get_terminal_size().lines};1H{"|/-+"[turn % 4]}\x1b8')
