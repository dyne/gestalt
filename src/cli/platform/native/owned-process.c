/* Original Gestalt implementation. SPDX-License-Identifier: MIT
 * Copyright (c) 2026 Dyne.org contributors.
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies
 * of the Software, and to permit persons to whom the Software is furnished to do
 * so, subject to the following conditions: The above copyright notice and this
 * permission notice shall be included in all copies or substantial portions of
 * the Software. THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
 * EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
 * MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO
 * EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES
 * OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE,
 * ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
 * DEALINGS IN THE SOFTWARE.
 */
#define _GNU_SOURCE
#ifndef _DARWIN_C_SOURCE
#define _DARWIN_C_SOURCE
#endif
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>
#include <errno.h>
#include <limits.h>
#include <wchar.h>
#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#define _WIN32_WINNT 0x0A00
#include <windows.h>
#include <io.h>
#include <fcntl.h>
#include "windows-storage-check.h"
#else
#include <unistd.h>
#include <fcntl.h>
#include <signal.h>
#include <poll.h>
#include <sys/wait.h>
#include <sys/ioctl.h>
#include <time.h>
#ifdef __linux__
#include <sched.h>
#include <sys/prctl.h>
#include <sys/mount.h>
#include <sys/stat.h>
#elif defined(__APPLE__)
#include <spawn.h>
#endif
#endif

/* Binary protocol: little-endian uint32 length, byte kind, payload. No shell,
 * JSON parser, executable source interpolation, PID-based recovery or TCP.
 * L commit launch, I stdin bytes, E stdin EOF, S stop; R ready, O stdout,
 * B stderr, A stdin frame drained, F root result, D proven empty,
 * U best-effort unknown, X error; W terminal dimensions, Z resize applied.
 */
#define MAX_FRAME (1024U * 1024U)
static unsigned char payload[MAX_FRAME];
static unsigned int terminal_columns, terminal_rows;
static int frame(unsigned char kind, const void *data, uint32_t size);
#ifdef _WIN32
static CRITICAL_SECTION output_lock;
static HANDLE control_input, control_output;
static int write_all(HANDLE fd, const void *data, uint32_t size) {
  const char *p = data;
  while (size) { DWORD n; if (!WriteFile(fd, p, size, &n, NULL) || !n) return -1; p += n; size -= n; }
  return 0;
}
static int read_all(HANDLE fd, void *data, uint32_t size) {
  char *p = data;
  while (size) { DWORD n; if (!ReadFile(fd, p, size, &n, NULL) || !n) return -1; p += n; size -= n; }
  return 0;
}
#else
static int write_all(int fd, const void *data, uint32_t size) {
  const char *p = data;
  while (size) { ssize_t n = write(fd, p, size); if (n < 0 && errno == EINTR) continue; if (n <= 0) return -1; p += n; size -= (uint32_t)n; }
  return 0;
}
static int read_all(int fd, void *data, uint32_t size) {
  char *p = data;
  while (size) { ssize_t n = read(fd, p, size); if (n < 0 && errno == EINTR) continue; if (n <= 0) return -1; p += n; size -= (uint32_t)n; }
  return 0;
}
#endif
static int frame(unsigned char kind, const void *data, uint32_t size) {
  unsigned char header[5]; uint32_t len = size + 1;
  for (unsigned int i = 0; i < 4; i++) header[i] = (unsigned char)(len >> (8 * i));
  header[4] = kind;
#ifdef _WIN32
  EnterCriticalSection(&output_lock);
  int result = write_all(control_output, header, 5);
  if (!result && size) result = write_all(control_output, data, size);
  LeaveCriticalSection(&output_lock);
#else
  int result = write_all(1, header, 5);
  if (!result && size) result = write_all(1, data, size);
#endif
  return result;
}
static int message(unsigned char kind, const char *text) { return frame(kind, text, (uint32_t)strlen(text)); }
static int read_frame(uint32_t *size) {
  unsigned char h[4];
#ifdef _WIN32
  HANDLE input = control_input;
#else
  int input = 0;
#endif
  if (read_all(input, h, 4)) return -1;
  uint32_t n = (uint32_t)h[0] | (uint32_t)h[1] << 8 | (uint32_t)h[2] << 16 | (uint32_t)h[3] << 24;
  if (!n || n > MAX_FRAME || read_all(input, payload, n)) return -1;
  *size = n - 1;
  return payload[0];
}

#ifndef _WIN32
/* Only one bounded stdin frame may be in flight. The controller waits for A
 * before sending the next I, while S remains independently writable. Never
 * block this output/control poll loop on a target that is not reading stdin. */
#define INPUT_BLOCK 32768U
struct input_queue { int fd, eof; uint32_t offset, size; unsigned char bytes[INPUT_BLOCK]; };
static int nonblocking(int fd) {
  int flags = fcntl(fd, F_GETFL);
  return flags < 0 ? -1 : fcntl(fd, F_SETFL, flags | O_NONBLOCK);
}
/* Each terminal is allocated here, never inherited from the controller. The
 * master carries one merged byte stream; a duplicate keeps input/output closes
 * independent. Terminal transport EOF requests stop in the TypeScript port. */
static int terminal_master = -1;
static int terminal_resize(unsigned int columns, unsigned int rows) {
  struct winsize size; memset(&size, 0, sizeof(size));
  size.ws_col = (unsigned short)columns; size.ws_row = (unsigned short)rows;
  return ioctl(terminal_master, TIOCSWINSZ, &size);
}
static int terminal_control(uint32_t size) {
  if (terminal_master < 0 || size != 4) return -1;
  unsigned int columns = payload[1] | (unsigned int)payload[2] << 8;
  unsigned int rows = payload[3] | (unsigned int)payload[4] << 8;
  if (!columns || columns > 32767 || !rows || rows > 32767 || terminal_resize(columns, rows)) return -1;
  return message('Z', "");
}
static int terminal_pipes(int in[2], int out[2], int err[2]) {
  int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
  if (master < 0) return -1;
  if (grantpt(master) || unlockpt(master)) { close(master); return -1; }
  char *name = ptsname(master);
  int slave = name ? open(name, O_RDWR | O_NOCTTY | O_CLOEXEC) : -1;
  if (slave < 0) { close(master); return -1; }
  int input = dup(master);
  if (input < 0 || fcntl(input, F_SETFD, FD_CLOEXEC)) { if (input >= 0) close(input); close(slave); close(master); return -1; }
  terminal_master = master;
  if (terminal_resize(terminal_columns, terminal_rows)) { close(input); close(slave); close(master); terminal_master = -1; return -1; }
  in[0] = slave; in[1] = input; out[0] = master; out[1] = slave; err[0] = -1; err[1] = slave;
  return 0;
}
static void close_input(struct input_queue *input) {
  if (input->fd >= 0) close(input->fd);
  input->fd = -1; input->size = input->offset = 0;
}
static int queue_input(struct input_queue *input, int kind, uint32_t size) {
  if (kind == 'E') {
    if (terminal_columns) return -1;
    input->eof = 1;
    if (!input->size) close_input(input);
    return 0;
  }
  if (input->eof || input->size || size > INPUT_BLOCK) return -1;
  if (input->fd < 0 || !size) return message('A', "");
  memcpy(input->bytes, payload + 1, size); input->offset = 0; input->size = size;
  return 0;
}
static int drain_input(struct input_queue *input) {
  if (!input->size) return 0;
  ssize_t count = write(input->fd, input->bytes + input->offset, input->size - input->offset);
  if (count < 0) {
    if (errno == EINTR || errno == EAGAIN || errno == EWOULDBLOCK) return 0;
    if (errno != EPIPE) return -1;
    /* An executable may close stdin early. Retire that pipe and acknowledge
     * the discarded frame so it cannot strand the controller's input pump. */
    close_input(input); return message('A', "");
  }
  if (!count) return -1;
  input->offset += (uint32_t)count;
  if (input->offset == input->size) {
    input->offset = input->size = 0;
    if (input->eof) close_input(input);
    return message('A', "");
  }
  return 0;
}
static uint64_t millis(void) {
  struct timespec t; if (clock_gettime(CLOCK_MONOTONIC, &t)) return 0;
  return (uint64_t)t.tv_sec * 1000 + (uint64_t)t.tv_nsec / 1000000;
}
#endif
#ifdef __linux__
static int mapping(const char *file, unsigned int id) {
  char data[96]; int size = snprintf(data, sizeof(data), "%u %u 1\n", id, id);
  int fd = open(file, O_WRONLY | O_CLOEXEC); if (fd < 0) return -1;
  int result = write_all(fd, data, (uint32_t)size); int error = errno; close(fd); errno = error; return result;
}
static int namespace_error(const char *stage, int error, unsigned int uid, unsigned int gid) {
  struct stat info; int known = stat("/proc/self/setgroups", &info) == 0;
  char state[16] = "unreadable", policy[128] = "unreadable", caps[32] = "unreadable", text[900];
  int fd = open("/proc/self/setgroups", O_RDONLY | O_CLOEXEC);
  if (fd >= 0) { ssize_t n = read(fd, state, sizeof(state) - 1); if (n >= 0) state[n] = 0; close(fd); }
  state[strcspn(state, "\r\n")] = 0;
  fd = open("/proc/self/attr/current", O_RDONLY | O_CLOEXEC);
  if (fd >= 0) { ssize_t n = read(fd, policy, sizeof(policy) - 1); if (n >= 0) policy[n] = 0; close(fd); }
  policy[strcspn(policy, "\r\n")] = 0;
  FILE *status = fopen("/proc/self/status", "r");
  if (status) {
    char line[256];
    while (fgets(line, sizeof(line), status)) if (strncmp(line, "CapEff:", 7) == 0) {
      (void)sscanf(line + 7, "%31s", caps); break;
    }
    fclose(status);
  }
  snprintf(text, sizeof(text), "Namespace setup refused: stage=%s errno=%d (%s) requested-uid=%u requested-gid=%u euid=%u egid=%u dumpable=%d setgroups-owner=%ld:%ld mode=%lo state=%s CapEff=%s policy=%s",
      stage, error, strerror(error), uid, gid, (unsigned int)geteuid(), (unsigned int)getegid(), prctl(PR_GET_DUMPABLE),
      known ? (long)info.st_uid : -1, known ? (long)info.st_gid : -1, known ? (unsigned long)(info.st_mode & 0777) : 0, state, caps, policy);
  message('X', text); return 2;
}
static void graceful(int sig) { (void)sig; (void)kill(-1, SIGTERM); }
static void init_process(char **argv, int in[2], int out[2], int err[2], int life[2], int status[2], int ready[2]) {
  close(life[1]); close(status[0]); close(ready[0]);
  /* Parent might have died before prctl. No target is created until both the
   * kernel death signal and the private parent-liveness pipe are established. */
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) < 0) _exit(110);
  struct pollfd parent = { life[0], POLLIN | POLLHUP, 0 };
  if (poll(&parent, 1, 0) < 0 || (parent.revents & POLLHUP)) _exit(111);
  if (mount(NULL, "/", NULL, MS_REC | MS_PRIVATE, NULL) || mount("proc", "/proc", "proc", MS_NOSUID | MS_NOEXEC | MS_NODEV, NULL)) _exit(112);
  struct sigaction action; memset(&action, 0, sizeof(action)); action.sa_handler = graceful; sigemptyset(&action.sa_mask);
  if (sigaction(SIGUSR1, &action, NULL)) _exit(113);
  int launch[2]; if (pipe2(launch, O_CLOEXEC)) _exit(114);
  pid_t root = fork();
  if (root < 0) _exit(115);
  if (!root) {
    close(launch[0]);
    if (terminal_columns && (setsid() < 0 || ioctl(in[0], TIOCSCTTY, 0))) {
      int error = errno; (void)write_all(launch[1], &error, sizeof(error)); _exit(116);
    }
    if (dup2(in[0], 0) < 0 || dup2(out[1], 1) < 0 || dup2(err[1], 2) < 0) _exit(116);
    signal(SIGPIPE, SIG_DFL);
    /* All nonstandard descriptors are CLOEXEC; none of the lifetime/control
     * writers can reach the managed executable or its descendants. */
    execv(argv[0], argv);
    int error = errno; (void)write_all(launch[1], &error, sizeof(error)); _exit(127);
  }
  close(launch[1]); close(in[0]); close(in[1]); close(out[0]); close(out[1]); close(err[0]); close(err[1]);
  int error = 0; ssize_t n;
  do { n = read(launch[0], &error, sizeof(error)); } while (n < 0 && errno == EINTR);
  close(launch[0]);
  if (n != 0) { (void)write_all(ready[1], &error, sizeof(error)); _exit(117); }
  error = 0; if (write_all(ready[1], &error, sizeof(error))) _exit(118); close(ready[1]);
  int result; pid_t waited;
  do { waited = waitpid(root, &result, 0); } while (waited < 0 && errno == EINTR);
  if (waited != root) _exit(119);
  if (write_all(status[1], &result, sizeof(result))) _exit(120);
  /* Exiting PID-namespace init invokes zap_pid_ns_processes: allocation is
   * disabled, remaining members killed and waited for before init is reaped. */
  _exit(0);
}
static int run_owned(char **argv, unsigned int grace, pid_t controller) {
  if (prctl(PR_SET_PDEATHSIG, SIGKILL) || getppid() != controller) return 2;
  if (prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0)) return 2;
  unsigned int uid = getuid(), gid = getgid();
  if (unshare(CLONE_NEWUSER | CLONE_NEWNS)) return namespace_error("unshare-user-mount", errno, uid, gid);
  int groups = open("/proc/self/setgroups", O_WRONLY | O_CLOEXEC);
  if (groups < 0) return namespace_error("setgroups-open", errno, uid, gid);
  if (write_all(groups, "deny", 4)) { int error = errno; close(groups); return namespace_error("setgroups-write", error, uid, gid); }
  close(groups);
  if (mapping("/proc/self/uid_map", uid)) return namespace_error("uid-map", errno, uid, gid);
  if (mapping("/proc/self/gid_map", gid)) return namespace_error("gid-map", errno, uid, gid);
  if (unshare(CLONE_NEWPID)) return namespace_error("unshare-pid", errno, uid, gid);
  int in[2], out[2], err[2], life[2], status[2], ready[2];
  if ((terminal_columns ? terminal_pipes(in, out, err) : (pipe2(in, O_CLOEXEC) || pipe2(out, O_CLOEXEC) || pipe2(err, O_CLOEXEC))) || pipe2(life, O_CLOEXEC) || pipe2(status, O_CLOEXEC) || pipe2(ready, O_CLOEXEC)) return 2;
  if (nonblocking(in[1])) return 2;
  pid_t init = fork(); if (init < 0) return 2;
  if (!init) init_process(argv, in, out, err, life, status, ready);
  close(in[0]); close(out[1]); close(err[1]); close(life[0]); close(status[1]); close(ready[1]);
  /* This direct child PID cannot be reused until our exact waitpid reaps it. */
  int start_error = -1;
  if (read_all(ready[0], &start_error, sizeof(start_error)) || start_error) {
    (void)kill(init, SIGKILL); while (waitpid(init, NULL, 0) < 0 && errno == EINTR) {}
    message('F', "spawn-error:Native launch failed before readiness"); message('D', "linux-pid-namespace"); return 0;
  }
  close(ready[0]); message('R', "linux-pid-namespace");
  struct input_queue input = { .fd = in[1] };
  int stopping = 0, reaped = 0, output_open = 1, error_open = !terminal_columns, control_open = 1, root_result = 0, have_result = 0;
  uint64_t deadline = 0;
  while (!reaped || output_open || error_open) {
    struct pollfd fds[4] = {{control_open ? 0 : -1, POLLIN | POLLHUP, 0}, {output_open ? out[0] : -1, POLLIN | POLLHUP, 0}, {error_open ? err[0] : -1, POLLIN | POLLHUP, 0}, {input.size ? input.fd : -1, POLLOUT, 0}};
    if (poll(fds, 4, 10) < 0 && errno != EINTR) { message('X', "Ownership control poll failed"); break; }
    if (fds[0].revents & (POLLIN | POLLHUP)) {
      uint32_t size; int kind = read_frame(&size);
      if (kind == 'I' || kind == 'E') { if (queue_input(&input, kind, size)) { message('X', "Invalid or failed queued stdin frame"); break; } }
      else if (kind == 'W') { if (terminal_control(size)) { message('X', "Terminal resize failed"); break; } }
      else if (kind == 'S' || kind < 0) {
        if (!stopping && !reaped) { (void)kill(init, SIGUSR1); deadline = millis() + (kind < 0 ? 0 : grace); stopping = 1; }
        if (kind < 0) control_open = 0;
      } else if (kind != 'I' && kind != 'E') { message('X', "Invalid ownership control frame"); stopping = 1; deadline = 0; }
    }
    for (int i = 1; i < 3; i++) if (fds[i].revents & (POLLIN | POLLHUP)) {
      unsigned char bytes[32768]; ssize_t n = read(fds[i].fd, bytes, sizeof(bytes));
      if (n > 0) { if (frame(i == 1 ? 'O' : 'B', bytes, (uint32_t)n)) { (void)kill(init, SIGKILL); } }
      else if (n == 0 || (terminal_columns && i == 1 && n < 0 && errno == EIO)) { close(fds[i].fd); if (i == 1) output_open = 0; else error_open = 0; }
      else if (errno != EINTR) { message('X', "Owned stream read failed"); break; }
    }
    if (fds[3].revents & (POLLOUT | POLLERR | POLLHUP))
      if (drain_input(&input)) { message('X', "Owned stdin write failed"); break; }
    if (!reaped && stopping && millis() >= deadline) (void)kill(init, SIGKILL);
    if (!reaped) {
      pid_t waited = waitpid(init, NULL, WNOHANG);
      if (waited == init) {
        reaped = 1; close(life[1]); close_input(&input);
        have_result = read_all(status[0], &root_result, sizeof(root_result)) == 0;
      } else if (waited < 0 && errno != EINTR) { message('X', "Exact namespace-init wait failed"); break; }
    }
  }
  if (!reaped) { (void)kill(init, SIGKILL); while (waitpid(init, NULL, 0) < 0 && errno == EINTR) {} return 2; }
  char text[80];
  if (have_result && WIFEXITED(root_result)) snprintf(text, sizeof(text), "exit:%d", WEXITSTATUS(root_result));
  else if (have_result && WIFSIGNALED(root_result)) snprintf(text, sizeof(text), "signal:%d", WTERMSIG(root_result));
  else snprintf(text, sizeof(text), "signal:9");
  message('F', text); message('D', "linux-pid-namespace"); return 0;
}
#elif defined(__APPLE__)
extern char **environ;
static int mac_pipe(int pair[2]) {
  if (pipe(pair)) return -1;
  if (fcntl(pair[0], F_SETFD, FD_CLOEXEC) || fcntl(pair[1], F_SETFD, FD_CLOEXEC)) {
    close(pair[0]); close(pair[1]); return -1;
  }
  return 0;
}
static void mac_pause(unsigned int ms) {
  struct timespec remaining = { ms / 1000, (long)(ms % 1000) * 1000000 };
  while (nanosleep(&remaining, &remaining) && errno == EINTR) {}
}
/* This direct child pins the private process-group identity until reaped.
 * Its pipe has exactly one writer, in the supervisor. A supervisor crash
 * therefore also attempts bounded cleanup, without claiming kernel containment. */
static void mac_anchor(int life[2], int ready[2], unsigned int grace) {
  close(life[1]); close(ready[0]);
  signal(SIGTERM, SIG_IGN); signal(SIGINT, SIG_IGN);
  int error = setpgid(0, 0) ? errno : 0;
  if (write_all(ready[1], &error, sizeof(error)) || error) _exit(121);
  close(ready[1]); close(0); close(1); close(2);
  char byte; ssize_t n;
  do { n = read(life[0], &byte, 1); } while (n < 0 && errno == EINTR);
  /* The anchor is itself still a member of this private group; no lookup or
   * stale PID recovery is involved. Detached descendants remain outside it. */
  (void)kill(0, SIGTERM); mac_pause(grace); (void)kill(0, SIGKILL); _exit(122);
}
static int mac_live_anchor(pid_t anchor, int *reaped) {
  if (*reaped) return 0;
  pid_t state = waitpid(anchor, NULL, WNOHANG);
  if (state == anchor) { *reaped = 1; return 0; }
  if (state != 0) return 0;
  return getpgid(anchor) == anchor && getsid(anchor) == getpid();
}
static int mac_signal_group(pid_t anchor, int *reaped, int signal_number) {
  if (!mac_live_anchor(anchor, reaped)) return -1;
  /* Even if the anchor exits here, it remains our unreaped direct child:
   * its PID cannot be reused for a replacement group before this signal. */
  return kill(-anchor, signal_number);
}
static int run_owned(char **argv, unsigned int grace, pid_t controller) {
  if (getppid() != controller || setsid() < 0) {
    message('F', "spawn-error:Private macOS session could not be established");
    message('U', "macOS session unavailable; retain scratch"); return 0;
  }
  int life[2], ready[2];
  if (mac_pipe(life) || mac_pipe(ready)) return 2;
  pid_t anchor = fork(); if (anchor < 0) return 2;
  if (!anchor) mac_anchor(life, ready, grace);
  close(life[0]); close(ready[1]);
  int reaped = 0, start_error = -1;
  if (read_all(ready[0], &start_error, sizeof(start_error)) || start_error || !mac_live_anchor(anchor, &reaped)) {
    if (!reaped) { (void)kill(anchor, SIGKILL); while (waitpid(anchor, NULL, 0) < 0 && errno == EINTR) {} }
    message('F', "spawn-error:Live macOS group anchor unavailable"); message('U', "macOS anchor unavailable; retain scratch"); return 0;
  }
  close(ready[0]);
  int in[2], out[2], err[2];
  if (terminal_columns ? terminal_pipes(in, out, err) : (mac_pipe(in) || mac_pipe(out) || mac_pipe(err))) return 2;
  if (terminal_columns) {
    /* The helper is the private session leader, while the live anchor pins its
     * foreground group. The target joins that group atomically at spawn. */
    signal(SIGTTOU, SIG_IGN);
    if (ioctl(in[0], TIOCSCTTY, 0) || tcsetpgrp(in[0], anchor)) { message('X', "Owned macOS controlling terminal could not be established"); return 2; }
  }
  if (nonblocking(in[1])) return 2;
  posix_spawnattr_t attributes; posix_spawn_file_actions_t actions;
  if (posix_spawnattr_init(&attributes) || posix_spawn_file_actions_init(&actions)) return 2;
  sigset_t defaults, mask; sigemptyset(&defaults); sigemptyset(&mask);
  sigaddset(&defaults, SIGTERM); sigaddset(&defaults, SIGINT); sigaddset(&defaults, SIGPIPE); sigaddset(&defaults, SIGHUP); sigaddset(&defaults, SIGQUIT); sigaddset(&defaults, SIGTTOU);
  short flags = POSIX_SPAWN_SETPGROUP | POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK;
#ifdef POSIX_SPAWN_CLOEXEC_DEFAULT
  flags |= POSIX_SPAWN_CLOEXEC_DEFAULT;
#endif
  int setup = posix_spawnattr_setflags(&attributes, flags) || posix_spawnattr_setpgroup(&attributes, anchor) ||
      posix_spawnattr_setsigdefault(&attributes, &defaults) || posix_spawnattr_setsigmask(&attributes, &mask) ||
      posix_spawn_file_actions_adddup2(&actions, in[0], 0) || posix_spawn_file_actions_adddup2(&actions, out[1], 1) ||
      posix_spawn_file_actions_adddup2(&actions, err[1], 2) || posix_spawn_file_actions_addclose(&actions, life[1]);
  pid_t root = -1;
  int spawned = setup ? EINVAL : posix_spawn(&root, argv[0], &actions, &attributes, argv, environ);
  posix_spawn_file_actions_destroy(&actions); posix_spawnattr_destroy(&attributes);
  close(in[0]); close(out[1]); close(err[1]);
  if (spawned) {
    (void)mac_signal_group(anchor, &reaped, SIGKILL);
    if (!reaped) while (waitpid(anchor, NULL, 0) < 0 && errno == EINTR) {}
    char reason[160]; snprintf(reason, sizeof(reason), "spawn-error:Native macOS launch failed (%d: %s)", spawned, strerror(spawned));
    message('F', reason); message('U', "macOS launch failed; complete descendant absence is unknown; retain scratch"); return 0;
  }
  message('R', "macos-session-group");
  struct input_queue input = { .fd = in[1] };
  int stopping = 0, forced = 0, root_reaped = 0, output_open = 1, error_open = !terminal_columns, control_open = 1, result_sent = 0, anchor_lost = 0;
  uint64_t deadline = 0, drain_deadline = 0;
  while (1) {
    if (!root_reaped) {
      int status; pid_t waited = waitpid(root, &status, WNOHANG);
      if (waited == root) {
        char result[64]; root_reaped = 1;
        if (WIFEXITED(status)) snprintf(result, sizeof(result), "exit:%d", WEXITSTATUS(status));
        else if (WIFSIGNALED(status)) snprintf(result, sizeof(result), "signal:%d", WTERMSIG(status));
        else { message('U', "macOS command status unavailable; retain scratch"); break; }
        message('F', result); result_sent = 1;
      } else if (waited < 0 && errno != EINTR) { message('U', "macOS command wait failed; retain scratch"); break; }
    }
    if (root_reaped && !stopping) {
      if (mac_signal_group(anchor, &reaped, SIGTERM)) anchor_lost = 1;
      stopping = 1; deadline = millis() + grace;
    }
    if (!forced && !anchor_lost && !mac_live_anchor(anchor, &reaped)) anchor_lost = 1;
    if (anchor_lost) { message('U', "macOS live group anchor lost; no stale group signal; retain scratch"); break; }
    if (stopping && !forced && millis() >= deadline) {
      if (mac_signal_group(anchor, &reaped, SIGKILL)) { message('U', "macOS group escalation could not be verified; retain scratch"); break; }
      forced = 1; drain_deadline = millis() + 1000;
    }
    if (forced) {
      if (!reaped) { pid_t waited = waitpid(anchor, NULL, WNOHANG); if (waited == anchor) reaped = 1; }
      if ((root_reaped && reaped && !output_open && !error_open) || millis() >= drain_deadline) break;
    }
    struct pollfd fds[4] = {{control_open ? 0 : -1, POLLIN | POLLHUP, 0}, {output_open ? out[0] : -1, POLLIN | POLLHUP, 0}, {error_open ? err[0] : -1, POLLIN | POLLHUP, 0}, {input.size ? input.fd : -1, POLLOUT, 0}};
    if (poll(fds, 4, 10) < 0 && errno != EINTR) { message('U', "macOS group supervision poll failed; retain scratch"); break; }
    if (fds[0].revents & (POLLIN | POLLHUP)) {
      uint32_t size; int kind = read_frame(&size);
      if (kind == 'I' || kind == 'E') { if (queue_input(&input, kind, size)) { message('U', "macOS queued stdin frame failed; retain scratch"); break; } }
      else if (kind == 'W') { if (terminal_control(size)) { message('U', "macOS terminal resize failed; retain scratch"); break; } }
      else if (kind == 'S' || kind < 0) {
        if (!stopping) {
          if (mac_signal_group(anchor, &reaped, SIGTERM)) anchor_lost = 1;
          stopping = 1; deadline = millis() + grace;
        }
        if (kind < 0) control_open = 0;
      } else if (kind != 'I' && kind != 'E') { message('U', "macOS control channel invalid; retain scratch"); break; }
    }
    for (int i = 1; i < 3; i++) if (fds[i].revents & (POLLIN | POLLHUP)) {
      unsigned char bytes[32768]; ssize_t n = read(fds[i].fd, bytes, sizeof(bytes));
      if (n > 0) { if (frame(i == 1 ? 'O' : 'B', bytes, (uint32_t)n)) { stopping = 1; deadline = 0; } }
      else if (n == 0 || (terminal_columns && i == 1 && n < 0 && errno == EIO)) { close(fds[i].fd); if (i == 1) output_open = 0; else error_open = 0; }
      else if (errno != EINTR) { message('U', "macOS stream inspection failed; retain scratch"); anchor_lost = 1; }
    }
    if (fds[3].revents & (POLLOUT | POLLERR | POLLHUP))
      if (drain_input(&input)) { message('U', "macOS stdin write failed; retain scratch"); break; }
  }
  close_input(&input); if (output_open) close(out[0]); if (error_open) close(err[0]);
  /* EOF also makes a surviving anchor attempt bounded group cleanup. A helper
   * or anchor crash still has no kernel whole-descendant guarantee on macOS. */
  close(life[1]);
  if (!result_sent) message('U', "macOS command result unavailable after bounded cleanup; retain scratch");
  message('U', "macOS best-effort group cleanup ended; detached descendants may survive; complete absence unknown; retain scratch");
  return 0;
}
#else
static volatile LONG output_failed = 0;
/* Both byte pipes and ConPTY take synchronous writes. Keep them off the
 * control observer and publish only one slot until the frame is drained. */
struct windows_input {
  HANDLE pipe, ready;
  volatile LONG stopping, pending, eof, failed;
  SRWLOCK write_lock;
  BOOL writing;
  uint32_t size; unsigned char bytes[32768];
};
static LONG input_flag(volatile LONG *flag) {
  return InterlockedCompareExchange(flag, 0, 0);
}
static DWORD write_windows_input(struct windows_input *input) {
  AcquireSRWLockExclusive(&input->write_lock);
  input->writing = TRUE;
  ReleaseSRWLockExclusive(&input->write_lock);
  DWORD error = ERROR_SUCCESS;
  DWORD offset = 0;
  while (offset < input->size) {
    if (input_flag(&input->stopping)) { error = ERROR_OPERATION_ABORTED; break; }
    DWORD count;
    if (!WriteFile(input->pipe, input->bytes + offset, input->size - offset, &count, NULL)) { error = GetLastError(); break; }
    if (!count) { error = ERROR_WRITE_FAULT; break; }
    offset += count;
  }
  AcquireSRWLockExclusive(&input->write_lock);
  input->writing = FALSE;
  ReleaseSRWLockExclusive(&input->write_lock);
  return error;
}
static DWORD WINAPI pump_windows_input(void *argument) {
  struct windows_input *input = argument;
  for (;;) {
    if (WaitForSingleObject(input->ready, INFINITE) != WAIT_OBJECT_0) {
      InterlockedExchange(&input->failed, 1); break;
    }
    if (input_flag(&input->stopping)) break;
    if (input_flag(&input->pending)) {
      DWORD error = input->pipe ? write_windows_input(input) : ERROR_SUCCESS;
      if (input_flag(&input->stopping)) break;
      if (error != ERROR_SUCCESS) {
        if (!terminal_columns && error != ERROR_BROKEN_PIPE && error != ERROR_NO_DATA && error != ERROR_PIPE_NOT_CONNECTED) {
          InterlockedExchange(&input->failed, 1); break;
        }
        /* A target may close stdin early. Retire the pipe and acknowledge a
         * discarded byte frame, including later frames on the same channel. */
        CloseHandle(input->pipe); input->pipe = NULL;
      }
      InterlockedExchange(&input->pending, 0);
      if (message('A', "")) { InterlockedExchange(&output_failed, 1); break; }
      if (error != ERROR_SUCCESS && terminal_columns) break;
    }
    /* Read EOF before pending: the observer publishes any accepted slot
     * before EOF. A coalesced wake still drains that slot before closing. */
    if (input_flag(&input->eof) && !input_flag(&input->pending)) break;
  }
  if (input->pipe) CloseHandle(input->pipe);
  return 0;
}
static int stop_windows_input(struct windows_input *input, HANDLE thread) {
  InterlockedExchange(&input->stopping, 1);
  if (!SetEvent(input->ready)) return -1;
  ULONGLONG deadline = GetTickCount64() + 5000;
  for (;;) {
    /* Only cancel target writes, never a protocol frame on the same worker.
     * Cancellation can miss the interval before WriteFile starts, so retry. */
    if (TryAcquireSRWLockExclusive(&input->write_lock)) {
      if (input->writing) (void)CancelSynchronousIo(thread);
      ReleaseSRWLockExclusive(&input->write_lock);
    }
    ULONGLONG now = GetTickCount64();
    DWORD wait = now >= deadline ? 0 : (deadline - now > 10 ? 10 : (DWORD)(deadline - now));
    DWORD status = WaitForSingleObject(thread, wait);
    if (status == WAIT_OBJECT_0) break;
    if (status != WAIT_TIMEOUT || !wait) return -1;
  }
  CloseHandle(thread); CloseHandle(input->ready);
  return 0;
}
static int queue_windows_input(struct windows_input *input, HANDLE thread, int kind, uint32_t size) {
  if (kind == 'E') {
    if (terminal_columns) return 0;
    InterlockedExchange(&input->eof, 1);
  } else {
    if (size > sizeof(input->bytes) || input_flag(&input->pending) || input_flag(&input->eof) ||
        WaitForSingleObject(thread, 0) != WAIT_TIMEOUT) return -1;
    memcpy(input->bytes, payload + 1, size); input->size = size;
    InterlockedExchange(&input->pending, 1);
  }
  return SetEvent(input->ready) ? 0 : -1;
}
static DWORD WINAPI close_terminal(void *argument) {
  ClosePseudoConsole((HPCON)argument); return 0;
}
struct pump { HANDLE source; unsigned char kind; };
static DWORD WINAPI pump_output(void *argument) {
  struct pump *p = argument; unsigned char bytes[32768]; DWORD count;
  while (ReadFile(p->source, bytes, sizeof(bytes), &count, NULL) && count)
    if (frame(p->kind, bytes, count)) { InterlockedExchange(&output_failed, 1); break; }
  return 0;
}
static int active_processes(HANDLE job, DWORD *count) {
  JOBOBJECT_BASIC_ACCOUNTING_INFORMATION info;
  if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, &info, sizeof(info), NULL)) return -1;
  *count = info.ActiveProcesses; return 0;
}
/* Windows CRT quoting: count and write the same UTF16 units. Reserve one
 * unit for NUL; an allocation upper bound is not the CreateProcessW limit. */
#define WINDOWS_COMMAND_LINE_UNITS 32767U
static int command_line_add(wchar_t *line, size_t *used, size_t capacity, wchar_t unit, size_t count) {
  if (*used > capacity || count > capacity - *used) return 0;
  if (line) for (size_t i = 0; i < count; i++) line[*used + i] = unit;
  *used += count; return 1;
}
static int command_line_quote(int argc, wchar_t **argv, wchar_t *line, size_t capacity, size_t *length) {
  size_t used = 0;
  for (int i = 0; i < argc; i++) {
    if ((i && !command_line_add(line, &used, capacity, L' ', 1)) ||
        !command_line_add(line, &used, capacity, L'"', 1)) return 0;
    size_t slashes = 0;
    for (const wchar_t *s = argv[i]; ; s++) {
      if (*s == L'\\') {
        if (slashes == WINDOWS_COMMAND_LINE_UNITS - 1) return 0;
        slashes++; continue;
      }
      size_t factor = (*s == L'"' || !*s) ? 2 : 1;
      if (slashes > (WINDOWS_COMMAND_LINE_UNITS - 1) / factor ||
          !command_line_add(line, &used, capacity, L'\\', slashes * factor)) return 0;
      slashes = 0;
      if (!*s) break;
      if ((*s == L'"' && !command_line_add(line, &used, capacity, L'\\', 1)) ||
          !command_line_add(line, &used, capacity, *s, 1)) return 0;
    }
    if (!command_line_add(line, &used, capacity, L'"', 1)) return 0;
  }
  if (line) line[used] = 0;
  *length = used; return 1;
}
static wchar_t *command_line(int argc, wchar_t **argv) {
  size_t length;
  if (!command_line_quote(argc, argv, NULL, WINDOWS_COMMAND_LINE_UNITS - 1, &length) ||
      length + 1 > SIZE_MAX / sizeof(wchar_t)) { SetLastError(ERROR_FILENAME_EXCED_RANGE); return NULL; }
  wchar_t *line = calloc(length + 1, sizeof(wchar_t));
  if (!line) { SetLastError(ERROR_NOT_ENOUGH_MEMORY); return NULL; }
  size_t actual;
  if (!command_line_quote(argc, argv, line, length, &actual) || actual != length) {
    free(line); SetLastError(ERROR_INVALID_DATA); return NULL;
  }
  return line;
}
static BOOL WINAPI host_console_control(DWORD event) {
  /* The foreground payload still receives the event. Keep the job owner alive
   * while it waits for the payload and restores the caller's console modes. */
  return event == CTRL_C_EVENT || event == CTRL_BREAK_EVENT;
}

static int run_owned_windows(int argc, wchar_t **argv, unsigned int grace, BOOL host_console) {
  HANDLE job = CreateJobObjectW(NULL, NULL); if (!job) return 2;
  JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits; memset(&limits, 0, sizeof(limits));
  /* Neither BREAKAWAY_OK nor SILENT_BREAKAWAY_OK. No name and no inherited
   * job handle: controller EOF or helper crash closes the last ownership handle. */
  limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
  if (!SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) { CloseHandle(job); return 2; }
  SECURITY_ATTRIBUTES security = { sizeof(security), NULL, TRUE };
  HANDLE input_read = NULL, input_write = NULL, output_read = NULL, output_write = NULL, error_read = NULL, error_write = NULL;
  DWORD input_mode = 0, output_mode = 0;
  if (host_console) {
    /* stdin/stdout of the helper are its private control channel. Open the
     * shared console for the payload and preserve the caller's stderr. */
    input_read = CreateFileW(L"CONIN$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                            &security, OPEN_EXISTING, 0, NULL);
    output_write = CreateFileW(L"CONOUT$", GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                               &security, OPEN_EXISTING, 0, NULL);
    HANDLE self = GetCurrentProcess();
    if (!GetConsoleMode(input_read, &input_mode) || !GetConsoleMode(output_write, &output_mode) ||
        !DuplicateHandle(self, GetStdHandle(STD_ERROR_HANDLE), self, &error_write, 0, TRUE, DUPLICATE_SAME_ACCESS) ||
        !SetConsoleCtrlHandler(host_console_control, TRUE)) {
      message('X', "Owned launch could not open the caller's Windows console");
      CloseHandle(job); return 2;
    }
  } else if (!CreatePipe(&input_read, &input_write, &security, 0) || !CreatePipe(&output_read, &output_write, &security, 0) ||
      (!terminal_columns && !CreatePipe(&error_read, &error_write, &security, 0))) { CloseHandle(job); return 2; }
  if (!host_console &&
      (!SetHandleInformation(input_write, HANDLE_FLAG_INHERIT, 0) || !SetHandleInformation(output_read, HANDLE_FLAG_INHERIT, 0) ||
       (!terminal_columns && !SetHandleInformation(error_read, HANDLE_FLAG_INHERIT, 0)))) { CloseHandle(job); return 2; }
  HPCON terminal = NULL;
  if (terminal_columns) {
    COORD dimensions = { (SHORT)terminal_columns, (SHORT)terminal_rows };
    if (FAILED(CreatePseudoConsole(dimensions, input_read, output_write, 0, &terminal))) {
      message('X', "Owned ConPTY creation failed; no inherited terminal fallback"); CloseHandle(job); return 2;
    }
  }
  SIZE_T size = 0; InitializeProcThreadAttributeList(NULL, 2, 0, &size);
  LPPROC_THREAD_ATTRIBUTE_LIST attributes = malloc(size);
  HANDLE inherited[3] = {input_read, output_write, error_write};
  if (!attributes || !InitializeProcThreadAttributeList(attributes, 2, 0, &size) ||
      !UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_JOB_LIST, &job, sizeof(job), NULL, NULL) ||
      !(terminal_columns ? UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, terminal, sizeof(terminal), NULL, NULL) :
        UpdateProcThreadAttribute(attributes, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST, inherited, sizeof(inherited), NULL, NULL))) {
    message('X', "Atomic Windows job assignment unavailable; no suspended-process fallback"); CloseHandle(job); return 2;
  }
  /* A private helper console permits best-effort CTRL_BREAK to the owned
   * process group without broadcasting to the controller or other processes. */
  BOOL console = FALSE;
  if (!host_console) { FreeConsole(); if (!terminal_columns) console = AllocConsole(); }
  if (console) { HWND window = GetConsoleWindow(); if (window) ShowWindow(window, SW_HIDE); }
  STARTUPINFOEXW startup; memset(&startup, 0, sizeof(startup)); startup.StartupInfo.cb = sizeof(startup);
  startup.StartupInfo.dwFlags = terminal_columns ? 0 : STARTF_USESTDHANDLES;
  if (!terminal_columns && !host_console) startup.StartupInfo.dwFlags |= STARTF_USESHOWWINDOW;
  startup.StartupInfo.wShowWindow = SW_HIDE; startup.StartupInfo.hStdInput = input_read;
  startup.StartupInfo.hStdOutput = output_write; startup.StartupInfo.hStdError = error_write; startup.lpAttributeList = attributes;
  PROCESS_INFORMATION process; memset(&process, 0, sizeof(process));
  wchar_t *line = command_line(argc, argv);
  DWORD line_error = line ? 0 : GetLastError();
  /* ConPTY must install its own console handles in the child. Otherwise the
   * helper's standard-handle table can carry private protocol pipes into it.
   * The captured control_input/control_output values remain open and pinned. */
  if (terminal_columns &&
      (!SetStdHandle(STD_INPUT_HANDLE, NULL) || !SetStdHandle(STD_OUTPUT_HANDLE, NULL) || !SetStdHandle(STD_ERROR_HANDLE, NULL))) {
    message('X', "Owned ConPTY standard-handle isolation failed before payload launch"); CloseHandle(job); free(line); return 2;
  }
  BOOL created = line && CreateProcessW(argv[0], line, NULL, NULL, terminal_columns ? FALSE : TRUE,
      EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | (terminal_columns || host_console ? 0 : CREATE_NEW_PROCESS_GROUP),
      NULL, NULL, &startup.StartupInfo, &process);
  DWORD creation_error = created ? 0 : (line ? GetLastError() : line_error); free(line); DeleteProcThreadAttributeList(attributes); free(attributes);
  if (!host_console || !created) { CloseHandle(input_read); CloseHandle(output_write); }
  if (error_write) CloseHandle(error_write);
  if (!created) {
    char reason[128]; snprintf(reason, sizeof(reason), "spawn-error:Atomic job launch failed (%lu)", (unsigned long)creation_error); message('F', reason);
    DWORD active;
    if (!active_processes(job, &active) && active == 0) message('D', "windows-job");
    if (terminal) ClosePseudoConsole(terminal);
    CloseHandle(job); return 0;
  }
  CloseHandle(process.hThread);
  BOOL member = FALSE;
  if (!IsProcessInJob(process.hProcess, job, &member) || !member) { CloseHandle(job); message('X', "Atomic job membership not established"); return 2; }
  /* The helper exits on an unverified join. Keep worker state alive until
   * then, and leave any unsettled handle to process teardown. */
  static struct pump output, error;
  output.source = output_read; output.kind = 'O'; error.source = error_read; error.kind = 'B';
  HANDLE pumps[2] = {NULL, NULL};
  static struct windows_input input;
  HANDLE input_pump = NULL;
  if (!host_console) {
    pumps[0] = CreateThread(NULL, 0, pump_output, &output, 0, NULL);
    if (!terminal_columns) pumps[1] = CreateThread(NULL, 0, pump_output, &error, 0, NULL);
    if (!pumps[0] || (!terminal_columns && !pumps[1])) { CloseHandle(job); return 2; }
    InitializeSRWLock(&input.write_lock);
    input.pipe = input_write; input.ready = CreateEventW(NULL, FALSE, FALSE, NULL);
    input_pump = input.ready ? CreateThread(NULL, 0, pump_windows_input, &input, 0, NULL) : NULL;
    if (!input_pump) {
      if (input.ready) CloseHandle(input.ready);
      CloseHandle(input_write); CloseHandle(job); return 2;
    }
  }
  message('R', "windows-job");
  int stopping = 0, root_exited = 0, proven = 0; ULONGLONG deadline = 0; DWORD root_code = 1;
  while (1) {
    DWORD available = 0; BOOL control = PeekNamedPipe(control_input, NULL, 0, NULL, &available, NULL);
    if (!control || available) {
      uint32_t size; int kind = control ? read_frame(&size) : -1;
      if (!host_console && (kind == 'I' || kind == 'E')) { if (queue_windows_input(&input, input_pump, kind, size)) break; }
      else if (kind == 'W' && terminal_columns) {
        if (size != 4) { message('X', "Invalid terminal resize frame"); break; }
        unsigned int columns = payload[1] | (unsigned int)payload[2] << 8, rows = payload[3] | (unsigned int)payload[4] << 8;
        COORD dimensions = { (SHORT)columns, (SHORT)rows };
        if (!columns || columns > 32767 || !rows || rows > 32767 || FAILED(ResizePseudoConsole(terminal, dimensions)) || message('Z', "")) {
          message('X', "Owned ConPTY resize failed"); break;
        }
      }
      else if (kind == 'S' || kind < 0) {
        if (!stopping) {
          if (console && WaitForSingleObject(process.hProcess, 0) == WAIT_TIMEOUT) (void)GenerateConsoleCtrlEvent(CTRL_BREAK_EVENT, process.dwProcessId);
          stopping = 1; deadline = GetTickCount64() + (kind < 0 ? 0 : grace);
        }
      } else { message('X', "Invalid ownership control frame"); break; }
    }
    if (input_flag(&input.failed)) break;
    if (!root_exited && WaitForSingleObject(process.hProcess, 0) == WAIT_OBJECT_0) {
      if (!GetExitCodeProcess(process.hProcess, &root_code)) { message('X', "Root handle result unavailable"); break; }
      root_exited = 1;
    }
    DWORD active;
    if (active_processes(job, &active)) { message('X', "Job active-process accounting unavailable"); break; }
    if (active == 0) { proven = 1; break; }
    if (root_exited || (stopping && GetTickCount64() >= deadline) || input_flag(&output_failed))
      if (!TerminateJobObject(job, 137)) { message('X', "Owned job termination failed"); break; }
    Sleep(10);
  }
  /* Close the kill-on-close job promptly if the loop lost verification. A
   * failed input join must also exit without waiting on the output writer. */
  if (!proven) CloseHandle(job);
  int input_stopped = input_pump ? stop_windows_input(&input, input_pump) : 0;
  if (host_console) {
    if (!proven) WaitForSingleObject(process.hProcess, 5000);
    SetConsoleMode(input_read, input_mode);
    SetConsoleMode(output_write, output_mode);
    CloseHandle(input_read);
    CloseHandle(output_write);
  }
  if (!proven) return 2;
  if (input_stopped || input_flag(&input.failed)) { CloseHandle(job); return 2; }
  if (terminal) {
    /* Keep draining output on its own thread while ClosePseudoConsole waits
     * on older Windows. A bounded failure remains unknown, never release. */
    HANDLE closer = CreateThread(NULL, 0, close_terminal, terminal, 0, NULL);
    if (!closer || WaitForSingleObject(closer, 5000) != WAIT_OBJECT_0) { message('X', "Owned ConPTY close did not settle"); CloseHandle(job); return 2; }
    CloseHandle(closer);
  }
  if (!host_console && WaitForMultipleObjects(terminal_columns ? 1 : 2, pumps, TRUE, 5000) != WAIT_OBJECT_0) { message('X', "Owned output did not settle after empty job proof"); CloseHandle(job); return 2; }
  /* Empty job accounting can precede the process object's termination signal.
   * Keep the original handle, bound its settlement, then query its final code. */
  DWORD root_wait = WaitForSingleObject(process.hProcess, 5000);
  if (root_wait != WAIT_OBJECT_0) {
    DWORD error = root_wait == WAIT_FAILED ? GetLastError() : 0;
    char reason[160]; snprintf(reason, sizeof(reason), "Owned root handle did not settle after empty job/output proof (wait=%lu error=%lu)", (unsigned long)root_wait, (unsigned long)error);
    message('X', reason); CloseHandle(job); return 2;
  }
  if (!GetExitCodeProcess(process.hProcess, &root_code) || input_flag(&output_failed)) { message('X', "Owned root result/output verification failed after signalled handle"); CloseHandle(job); return 2; }
  if (pumps[0]) CloseHandle(pumps[0]);
  if (pumps[1]) CloseHandle(pumps[1]);
  if (output_read) CloseHandle(output_read);
  if (error_read) CloseHandle(error_read);
  char result[64]; snprintf(result, sizeof(result), "exit:%lu", (unsigned long)root_code); message('F', result);
  /* This handle identifies the same job created before launch, with breakaway
   * disabled. No PID scan, parent-exit inference or elapsed-time empty claim. */
  message('D', "windows-job"); CloseHandle(process.hProcess); CloseHandle(job); return 0;
}
#endif

#ifndef _WIN32
int main(int argc, char **argv) {
  if (argc < 7 || strcmp(argv[1], "--controller") || strcmp(argv[3], "--grace")) return 2;
  char *end; long controller = strtol(argv[2], &end, 10); if (*end || controller < 1 || controller > INT_MAX) return 2;
  long grace = strtol(argv[4], &end, 10); if (*end || grace < 0 || grace > 60000) return 2;
  int target = 6;
  if (!strcmp(argv[5], "--terminal")) {
    if (argc < 10) return 2;
    long columns = strtol(argv[6], &end, 10); if (*end || columns < 1 || columns > 32767) return 2;
    long rows = strtol(argv[7], &end, 10); if (*end || rows < 1 || rows > 32767) return 2;
    terminal_columns = (unsigned int)columns; terminal_rows = (unsigned int)rows; target = 9;
  }
  if (strcmp(argv[target - 1], "--")) return 2;
  signal(SIGPIPE, SIG_IGN);
  uint32_t size; if (read_frame(&size) != 'L' || size) return 2;
  return run_owned(argv + target, (unsigned int)grace, (pid_t)controller);
}
#endif

#ifdef _WIN32
int wmain(int argc, wchar_t **argv) {
  if (argc > 1 && !wcscmp(argv[1], L"--storage-check-v1")) {
    size_t units;
    if (!command_line_quote(argc, argv, NULL, WINDOWS_COMMAND_LINE_UNITS - 1, &units)) return 2;
    return gestalt_windows_storage_check(argc, argv);
  }
  InitializeCriticalSection(&output_lock);
  control_input = GetStdHandle(STD_INPUT_HANDLE); control_output = GetStdHandle(STD_OUTPUT_HANDLE);
  if (argc < 7 || wcscmp(argv[1], L"--controller") || wcscmp(argv[3], L"--grace")) return 2;
  wchar_t *end; long grace = wcstol(argv[4], &end, 10); if (*end || grace < 0 || grace > 60000) return 2;
  int target = 6;
  BOOL host_console = !wcscmp(argv[5], L"--host-console");
  if (host_console) target = 7;
  if (!wcscmp(argv[5], L"--terminal")) {
    if (argc < 10) return 2;
    long columns = wcstol(argv[6], &end, 10); if (*end || columns < 1 || columns > 32767) return 2;
    long rows = wcstol(argv[7], &end, 10); if (*end || rows < 1 || rows > 32767) return 2;
    terminal_columns = (unsigned int)columns; terminal_rows = (unsigned int)rows; target = 9;
  }
  if (argc <= target || wcscmp(argv[target - 1], L"--")) return 2;
  uint32_t size; if (read_frame(&size) != 'L' || size) return 2;
  return run_owned_windows(argc - target, argv + target, (unsigned int)grace, host_console);
}
#endif
