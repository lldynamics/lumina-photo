// Optional macOS sampler for a Node benchmark. Only observe the launching parent.
#include <inttypes.h>
#include <libproc.h>
#include <stdio.h>
#include <sys/resource.h>
#include <time.h>
#include <unistd.h>

int main(void) {
    const pid_t parent = getppid();
    struct rusage_info_v2 usage;
    while (parent > 1 && getppid() == parent) {
        if (proc_pid_rusage(parent, RUSAGE_INFO_V2, (rusage_info_t *)&usage) != 0) {
            perror("proc_pid_rusage");
            return 1;
        }
        printf("{\"at\":%lld,\"readBytes\":%" PRIu64 ",\"writtenBytes\":%" PRIu64
               ",\"pageIns\":%" PRIu64 "}\n", (long long)time(NULL) * 1000,
               usage.ri_diskio_bytesread, usage.ri_diskio_byteswritten, usage.ri_pageins);
        fflush(stdout);
        sleep(3);
    }
    return 0;
}
