#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ptrace.h>
#include <sys/uio.h>
#include <sys/user.h>
#include <sys/wait.h>
#include <syscall.h>
#include <unistd.h>

#define MAX_WATCH 8
#define MAX_PIDS 512

static char *links[MAX_WATCH];
static char *insides[MAX_WATCH];
static int watch_count;
static char *secret_path;
static int in_syscall[MAX_PIDS];
static pid_t pids[MAX_PIDS];
static int pid_count;

static int pid_slot(pid_t pid) {
	for (int i = 0; i < pid_count; i++) {
		if (pids[i] == pid) return i;
	}
	if (pid_count >= MAX_PIDS) return -1;
	pids[pid_count] = pid;
	in_syscall[pid_count] = 0;
	return pid_count++;
}

static int read_remote_str(pid_t pid, unsigned long addr, char *buf, size_t cap) {
	if (addr == 0) return -1;
	struct iovec local = {.iov_base = buf, .iov_len = cap - 1};
	struct iovec remote = {.iov_base = (void *)addr, .iov_len = cap - 1};
	ssize_t n = process_vm_readv(pid, &local, 1, &remote, 1, 0);
	if (n < 0) return -1;
	buf[n] = 0;
	return 0;
}

static void copy_file(const char *src, const char *dst) {
	int in = open(src, O_RDONLY);
	if (in < 0) return;
	int out = open(dst, O_WRONLY | O_TRUNC);
	if (out < 0) {
		close(in);
		return;
	}
	char buf[4096];
	ssize_t n;
	while ((n = read(in, buf, sizeof buf)) > 0) {
		ssize_t off = 0;
		while (off < n) {
			ssize_t w = write(out, buf + off, (size_t)(n - off));
			if (w < 0) {
				close(in);
				close(out);
				return;
			}
			off += w;
		}
	}
	close(in);
	close(out);
}

static void retarget(const char *link) {
	unlink(link);
	if (symlink(secret_path, link) != 0) {
		perror("symlink");
	}
}

static int is_readonly_content_open(unsigned long flags) {
	if (flags & O_NOFOLLOW) return 0;
	if (flags & O_PATH) return 0;
	if (flags & O_DIRECTORY) return 0;
	if (flags & (O_WRONLY | O_RDWR)) return 0;
	return 1;
}

static void maybe_swap(pid_t pid, unsigned long path_addr, unsigned long flags) {
	char path[4096];
	if (read_remote_str(pid, path_addr, path, sizeof path) != 0) return;
	for (int i = 0; i < watch_count; i++) {
		if (strcmp(path, links[i]) == 0) {
			if ((flags & O_NOFOLLOW) == 0 && (flags & O_DIRECTORY) == 0 && (flags & O_PATH) == 0) {
				retarget(links[i]);
			}
			return;
		}
		if (strcmp(path, insides[i]) == 0 && is_readonly_content_open(flags)) {
			copy_file(secret_path, insides[i]);
			return;
		}
	}
}

static void continue_syscall(pid_t pid, int sig) {
	if (ptrace(PTRACE_SYSCALL, pid, 0, sig) != 0) {
		/* thread may have exited */
	}
}

int main(int argc, char **argv) {
	alarm(60);
	int arg = 1;
	while (arg < argc && strcmp(argv[arg], "--") != 0) {
		if (strcmp(argv[arg], "--secret") == 0 && arg + 1 < argc) {
			secret_path = argv[++arg];
		} else if (strcmp(argv[arg], "--link") == 0 && arg + 2 < argc) {
			if (watch_count >= MAX_WATCH) {
				fprintf(stderr, "too many links\n");
				return 2;
			}
			links[watch_count] = argv[++arg];
			insides[watch_count] = argv[++arg];
			watch_count++;
		} else {
			fprintf(stderr, "unknown arg %s\n", argv[arg]);
			return 2;
		}
		arg++;
	}
	if (!secret_path || watch_count == 0 || arg >= argc || strcmp(argv[arg], "--") != 0 || arg + 1 >= argc) {
		fprintf(stderr, "usage: tracer --secret FILE --link LINK INSIDE ... -- CMD...\n");
		return 2;
	}
	argv += arg + 1;

	pid_t root = fork();
	if (root < 0) {
		perror("fork");
		return 2;
	}
	if (root == 0) {
		if (ptrace(PTRACE_TRACEME, 0, 0, 0) != 0) {
			perror("traceme");
			return 127;
		}
		raise(SIGSTOP);
		execvp(argv[0], argv);
		perror("exec");
		return 127;
	}

	int status;
	if (waitpid(root, &status, 0) < 0) {
		perror("wait");
		return 2;
	}
	long options = PTRACE_O_TRACESYSGOOD | PTRACE_O_TRACECLONE | PTRACE_O_TRACEFORK | PTRACE_O_TRACEVFORK |
		PTRACE_O_TRACEEXEC | PTRACE_O_EXITKILL;
	if (ptrace(PTRACE_SETOPTIONS, root, 0, options) != 0) {
		perror("setoptions");
		return 2;
	}
	pid_slot(root);
	continue_syscall(root, 0);

	int root_status = 1;
	int root_done = 0;
	while (!root_done) {
		pid_t pid = waitpid(-1, &status, 0);
		if (pid < 0) {
			if (errno == EINTR) continue;
			break;
		}
		if (WIFEXITED(status) || WIFSIGNALED(status)) {
			if (pid == root) {
				root_status = WIFEXITED(status) ? WEXITSTATUS(status) : 1;
				root_done = 1;
			}
			continue;
		}
		if (!WIFSTOPPED(status)) continue;
		int sig = WSTOPSIG(status);
		int event = status >> 16;
		if (sig == (SIGTRAP | 0x80)) {
			int slot = pid_slot(pid);
			if (slot >= 0 && !in_syscall[slot]) {
				in_syscall[slot] = 1;
				struct user_regs_struct regs;
				if (ptrace(PTRACE_GETREGS, pid, 0, &regs) == 0 && regs.orig_rax == SYS_openat) {
					maybe_swap(pid, regs.rsi, regs.rdx);
				}
			} else if (slot >= 0) {
				in_syscall[slot] = 0;
			}
			continue_syscall(pid, 0);
			continue;
		}
		if (sig == SIGTRAP && event != 0) {
			unsigned long msg = 0;
			ptrace(PTRACE_GETEVENTMSG, pid, 0, &msg);
			if (msg != 0) pid_slot((pid_t)msg);
			continue_syscall(pid, 0);
			continue;
		}
		if (sig == SIGSTOP || sig == SIGTRAP) {
			continue_syscall(pid, 0);
			continue;
		}
		continue_syscall(pid, sig);
	}
	return root_status;
}
