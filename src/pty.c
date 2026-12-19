/* anvil-pty: runs a command in a pseudo-terminal for Anvil IDE's terminal.
 *
 *   anvil-pty COLS ROWS command [args...]
 *
 * What arrives on stdin goes to the terminal, and what the terminal writes
 * goes to stdout. "\033]anvil;size;COLS;ROWS\007" on stdin resizes the
 * terminal instead of being typed. Exits with the command's exit status.
 * Built by Anvil IDE on first use with the same C compiler as programs. */

#define _DEFAULT_SOURCE
#define _DARWIN_C_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/select.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <termios.h>
#include <unistd.h>
#ifdef __APPLE__
#include <util.h>
#else
#include <pty.h>
#endif

static int write_all(int fd, const char *p, size_t n) {
  while (n > 0) {
    ssize_t w = write(fd, p, n);
    if (w < 0) {
      if (errno == EINTR) continue;
      return -1;
    }
    p += w;
    n -= (size_t)w;
  }
  return 0;
}

static const char RESIZE[] = "\033]anvil;size;";

int main(int argc, char **argv) {
  if (argc < 4) {
    fprintf(stderr, "usage: anvil-pty COLS ROWS command [args...]\n");
    return 2;
  }
  struct winsize ws;
  memset(&ws, 0, sizeof ws);
  ws.ws_col = (unsigned short)atoi(argv[1]);
  ws.ws_row = (unsigned short)atoi(argv[2]);
  int master;
  pid_t pid = forkpty(&master, NULL, NULL, &ws);
  if (pid < 0) {
    perror("anvil-pty: forkpty");
    return 1;
  }
  if (pid == 0) {
    execvp(argv[3], argv + 3);
    fprintf(stderr, "anvil-pty: cannot run %s: %s\n", argv[3], strerror(errno));
    _exit(127);
  }
  signal(SIGPIPE, SIG_IGN);
  static char buf[65536];
  int input_open = 1;
  for (;;) {
    fd_set fds;
    FD_ZERO(&fds);
    FD_SET(master, &fds);
    if (input_open) FD_SET(0, &fds);
    if (select(master + 1, &fds, NULL, NULL, NULL) < 0) {
      if (errno == EINTR) continue;
      break;
    }
    if (FD_ISSET(master, &fds)) {
      ssize_t n = read(master, buf, sizeof buf);
      if (n <= 0) break; /* the command ended */
      if (write_all(1, buf, (size_t)n) < 0) break;
    }
    if (input_open && FD_ISSET(0, &fds)) {
      ssize_t n = read(0, buf, sizeof buf);
      if (n <= 0) {
        /* the IDE closed the terminal */
        input_open = 0;
        kill(pid, SIGHUP);
        continue;
      }
      /* pass the input on, taking out size messages */
      char *p = buf;
      char *end = buf + n;
      while (p < end) {
        char *esc = memmem(p, (size_t)(end - p), RESIZE, sizeof RESIZE - 1);
        if (!esc) {
          write_all(master, p, (size_t)(end - p));
          break;
        }
        if (esc > p) write_all(master, p, (size_t)(esc - p));
        char *bel = memchr(esc, '\a', (size_t)(end - esc));
        if (!bel) break;
        int cols = 0, rows = 0;
        if (sscanf(esc + sizeof RESIZE - 1, "%d;%d", &cols, &rows) == 2 && cols > 0 && rows > 0) {
          ws.ws_col = (unsigned short)cols;
          ws.ws_row = (unsigned short)rows;
          ioctl(master, TIOCSWINSZ, &ws);
        }
        p = bel + 1;
      }
    }
  }
  int status = 0;
  waitpid(pid, &status, 0);
  return WIFEXITED(status) ? WEXITSTATUS(status) : 128 + (WIFSIGNALED(status) ? WTERMSIG(status) : 0);
}
