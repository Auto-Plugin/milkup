/* A hosted-test launcher. Restricts networking for this child process tree only.
 * It does not substitute for WebKit's process sandbox or change host settings. */
#define _GNU_SOURCE
#include <errno.h>
#include <stddef.h>
#include <stdio.h>
#include <sys/prctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>

#define RET(c) BPF_STMT(BPF_RET | BPF_K, (c))
#define EQ(v,y,n) BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K,(v),(y),(n))
#define LOAD(field) BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data,field))
#define DENIED (SECCOMP_RET_ERRNO | EPERM)

static int restrict_child(void) {
    /* Only linux amd64 test hosts. Reject compat arch and x32 syscall aliases. */
    const struct sock_filter code[] = {
        LOAD(arch), EQ(AUDIT_ARCH_X86_64,1,0), RET(SECCOMP_RET_KILL_PROCESS),
        LOAD(nr),
        BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K,0x40000000,0,1), RET(SECCOMP_RET_KILL_PROCESS),
        EQ(SYS_io_uring_setup,0,1), RET(DENIED),
        EQ(SYS_pidfd_getfd,0,1), RET(DENIED),
        EQ(SYS_socketpair,0,4), LOAD(args[0]), EQ(AF_UNIX,0,1), RET(SECCOMP_RET_ALLOW), RET(DENIED),
        EQ(SYS_socket,0,5), LOAD(args[0]), EQ(AF_UNIX,2,0), EQ(AF_NETLINK,1,0),
        RET(DENIED), RET(SECCOMP_RET_ALLOW),
        RET(SECCOMP_RET_ALLOW),
    };
    struct sock_fprog program = {sizeof(code)/sizeof(code[0]), (struct sock_filter *)code};
    if (prctl(PR_SET_NO_NEW_PRIVS,1,0,0,0)) return -1;
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &program);
}

int main(int argc,char **argv) {
    if (argc<2 || argv[1][0]!='/' || getuid()==0 || getuid()!=geteuid()) return 2;
    for (int n=0;n<3;n++) {
        struct stat st;
        if (!fstat(n,&st) && S_ISSOCK(st.st_mode)) return 3;
    }
    if (syscall(SYS_close_range,3U,~0U,0U)) {perror("close inherited fds");return 4;}
    if (restrict_child()) {perror("process-local address restriction");return 5;}
    execv(argv[1],argv+1);
    perror("exec controlled fixture");return 6;
}
