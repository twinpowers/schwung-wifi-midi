/*
 * WiFi MIDI — a Signal Chain MIDI FX that posts the slot's MIDI to the shared
 * RTP-MIDI session.
 *
 * WHICH NOTES IT SEES. A chain slot runs its MIDI FX in order, then hands the
 * result to the slot's synth; this module sits in that order and passes every
 * message through unchanged, so whatever it forwards is exactly what the synth
 * is about to play. That is what makes it work for any of the four tracks with
 * any sound generator — a module cannot see track MIDI, and JS cannot live in
 * a chain at all.
 *
 * WHY IT TALKS TO THE SOCKET DIRECTLY. The daemon in shared/wifi_midi binds an
 * AF_UNIX datagram socket (0666) and reads newline-terminated hex there; the
 * JavaScript library's --client process exists only because a JS module cannot
 * open a socket. Native code can, so this module sends straight to the daemon:
 * no child process, no pipe, no one-child limit, and nothing to restart when
 * the session comes and goes.
 *
 * REALTIME. process_midi() is the SPI callback. Nothing here allocates, logs,
 * opens a file or blocks: the socket is created once in create_instance(), and
 * each message is one non-blocking sendto(). A session that is down costs a
 * failed syscall and a counter, never a dropped note — the message is returned
 * to the chain either way.
 */
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#include "midi_fx_api_v1.h"

/* The shared session's socket: written by that daemon, read by every module. */
static const char WM_SOCKET_PATH[] = "/tmp/schwung-wifi-midi.sock";

typedef struct {
    int fd;                     /* unbound datagram socket, -1 if unavailable */
    struct sockaddr_un addr;
    int enabled;                /* per-slot bypass from the chain UI */
    unsigned long sent;         /* delivered to the socket */
    unsigned long failed;       /* session was down (or the write would block) */
} wm_t;

static const char WM_HEX[] = "0123456789abcdef";

/* One line: six hex digits and a newline, which is what the daemon parses. */
static void wm_encode(const uint8_t *msg, int len, char out[8])
{
    uint8_t status = msg[0];
    uint8_t d1 = len > 1 ? msg[1] : 0;
    uint8_t d2 = len > 2 ? msg[2] : 0;
    out[0] = WM_HEX[(status >> 4) & 0x0F];
    out[1] = WM_HEX[status & 0x0F];
    out[2] = WM_HEX[(d1 >> 4) & 0x0F];
    out[3] = WM_HEX[d1 & 0x0F];
    out[4] = WM_HEX[(d2 >> 4) & 0x0F];
    out[5] = WM_HEX[d2 & 0x0F];
    out[6] = '\n';
    out[7] = '\0';
}

static void *wm_create(const char *module_dir, const char *config_json)
{
    (void)module_dir;
    (void)config_json;
    wm_t *p = (wm_t *)calloc(1, sizeof(*p));
    if (!p) return NULL;
    p->enabled = 1;

    p->fd = socket(AF_UNIX, SOCK_DGRAM, 0);
    if (p->fd >= 0) {
        int flags = fcntl(p->fd, F_GETFL, 0);
        if (flags >= 0) (void)fcntl(p->fd, F_SETFL, flags | O_NONBLOCK);
        (void)fcntl(p->fd, F_SETFD, FD_CLOEXEC);
        p->addr.sun_family = AF_UNIX;
        strncpy(p->addr.sun_path, WM_SOCKET_PATH, sizeof(p->addr.sun_path) - 1);
    }
    return p;
}

static void wm_destroy(void *instance)
{
    wm_t *p = (wm_t *)instance;
    if (!p) return;
    if (p->fd >= 0) (void)close(p->fd);
    free(p);
}

static void wm_post(wm_t *p, const uint8_t *msg, int len)
{
    char line[8];
    wm_encode(msg, len, line);
    ssize_t wrote = sendto(p->fd, line, 7, MSG_DONTWAIT,
                           (const struct sockaddr *)&p->addr, sizeof(p->addr));
    if (wrote == 7) p->sent++;
    else p->failed++;
}

static int wm_process_midi(void *instance, const uint8_t *in_msg, int in_len,
                           uint8_t out_msgs[][3], int out_lens[], int max_out)
{
    wm_t *p = (wm_t *)instance;
    if (!p || !in_msg || in_len < 1) return 0;

    /* Mirror, then keep going: this is a tap, not an effect. */
    if (p->enabled && p->fd >= 0) wm_post(p, in_msg, in_len);

    if (max_out < 1 || in_len > 3) return 0;
    for (int i = 0; i < in_len; i++) out_msgs[0][i] = in_msg[i];
    out_lens[0] = in_len;
    return 1;
}

static int wm_tick(void *instance, int frames, int sample_rate,
                   uint8_t out_msgs[][3], int out_lens[], int max_out)
{
    (void)instance; (void)frames; (void)sample_rate;
    (void)out_msgs; (void)out_lens; (void)max_out;
    return 0;  /* nothing here generates MIDI on its own */
}

static void wm_set_param(void *instance, const char *key, const char *val)
{
    wm_t *p = (wm_t *)instance;
    if (!p || !key || !val) return;
    if (strcmp(key, "enabled") == 0) {
        /* The grid may write "0"/"1" or the option text. */
        p->enabled = !(strcmp(val, "0") == 0 || strcmp(val, "Off") == 0);
    } else if (strcmp(key, "reset") == 0) {
        p->sent = p->failed = 0;
    }
}

static int wm_get_param(void *instance, const char *key, char *buf, int buf_len)
{
    wm_t *p = (wm_t *)instance;
    if (!p || !key || !buf || buf_len < 2) return -1;
    if (strcmp(key, "enabled") == 0) return snprintf(buf, (size_t)buf_len, "%d", p->enabled ? 1 : 0);
    if (strcmp(key, "sent") == 0)    return snprintf(buf, (size_t)buf_len, "%lu", p->sent);
    if (strcmp(key, "failed") == 0)  return snprintf(buf, (size_t)buf_len, "%lu", p->failed);
    if (strcmp(key, "reset") == 0)   return snprintf(buf, (size_t)buf_len, "0");
    return -1;
}

static midi_fx_api_v1_t g_api = {
    .api_version       = MIDI_FX_API_VERSION,
    .create_instance   = wm_create,
    .destroy_instance  = wm_destroy,
    .process_midi      = wm_process_midi,
    .tick              = wm_tick,
    .set_param         = wm_set_param,
    .get_param         = wm_get_param,
};

/* midi_fx_api_v1.h forward-declares this struct and names it this way in
 * midi_fx_init_fn; the host pointer itself is not needed here, because the
 * session lives in a socket rather than behind a host callback. */
midi_fx_api_v1_t *move_midi_fx_init(const struct host_api_v1 *host)
{
    (void)host;
    return &g_api;
}
