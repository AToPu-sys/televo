// Starts the command it is given and waits for it. Exists so that macOS has an
// app to give Full Disk Access to: a background job's children use its rights.
#include <signal.h>
#include <spawn.h>
#include <stdio.h>
#include <sys/wait.h>
#include <unistd.h>
extern char **environ;
static pid_t child = 0;
static void forward(int sig) { if (child > 0) kill(child, sig); }
int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: TelevoGateway program [args]\n"); return 64; }
  signal(SIGTERM, forward); signal(SIGINT, forward);
  if (posix_spawn(&child, argv[1], NULL, NULL, argv + 1, environ) != 0) { perror("spawn"); return 71; }
  int status = 0;
  while (waitpid(child, &status, 0) < 0) { }
  return WIFEXITED(status) ? WEXITSTATUS(status) : 1;
}
