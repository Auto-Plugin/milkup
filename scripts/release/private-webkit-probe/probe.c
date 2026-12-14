/* Private GTK 3 / WebKit2GTK 4.1 engine witness. One process per prepared case.
 * Only admission.py observes the two live processes and seals the result.
 * Keep the original 800x900 viewport, A4, zero printer margins and disabled JS. */
#include <errno.h>
#include <glib-unix.h>
#include <glib/gstdio.h>
#include <gtk/gtk.h>
#include <stdio.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>
#include <webkit2/webkit2.h>
#include "probe-identity.h"

enum phase { READY, LOADING, LOADED, PRINTING, PRINTED, CLOSED, FAILED };
static enum phase phase;
static WebKitWebView *view;
static WebKitPrintOperation *operation;
static const char *fixture;
static char *mode;
static char *html, *case_dir, *scratch, *destination;
static guint timer;
static gint64 load_started, load_finished, submitted;

static void fail(const char *reason)
{
    if (phase != FAILED) g_printerr("PROBE_FAILED phase=%d %s\n", phase, reason);
    phase = FAILED;
    if (gtk_main_level()) gtk_main_quit();
}

static gboolean expired(gpointer data)
{
    (void)data;
    timer = 0;
    fail("timeout");
    return G_SOURCE_REMOVE;
}

static void enter(enum phase next, const char *event, guint seconds)
{
    if (timer) g_source_remove(timer);
    phase = next;
    timer = g_timeout_add_seconds(seconds, expired, NULL);
    g_print("%s pid=%d mode=%s\n", event, (int)getpid(), mode);
    fflush(stdout);
}

static gboolean regular(const char *name)
{
    struct stat st;
    return lstat(name, &st) == 0 && S_ISREG(st.st_mode) &&
           st.st_uid == getuid() && st.st_size > 0;
}

static gboolean absent(const char *name)
{
    struct stat st;
    return lstat(name, &st) < 0 && errno == ENOENT;
}

static gboolean fresh_outputs(void)
{
    return absent("result.pdf") && absent("ui-proof") && absent("result.json");
}

static gboolean matching_runtime(void)
{
    gchar *marker = NULL;
    gsize length = 0;
    const char expected[] = INSTALL_SHA "\n";
    gboolean ok = g_file_get_contents("/usr/share/milkup/private-webkit-install.sha256",
                                      &marker, &length, NULL) &&
                  length == sizeof expected - 1 && !memcmp(marker, expected, length);
    g_free(marker);
    return ok && webkit_get_major_version() == 2 && webkit_get_minor_version() == 54 &&
           webkit_get_micro_version() == 4;
}

static gboolean read_case(void)
{
    struct stat st;
    if (lstat(case_dir, &st) || !S_ISDIR(st.st_mode) || st.st_uid != getuid() ||
        (st.st_mode & 0022) || chdir(case_dir)) return FALSE;
    mode = g_path_get_basename(case_dir);
    if (!strcmp(mode, "engine-links")) fixture = LINKS_SHA;
    else if (!strcmp(mode, "engine-no-links")) fixture = NO_LINKS_SHA;
    else if (!strcmp(mode, "engine-radical")) fixture = RADICAL_SHA;
    else return FALSE;
    if (!regular("case.json") || !regular("input.html") || !absent("begin.json") ||
        !absent("mapped.json") || !fresh_outputs()) return FALSE;
    gsize length = 0;
    if (!g_file_get_contents("input.html", &html, &length, NULL) ||
        length != strlen(html) || !g_utf8_validate(html, length, NULL)) return FALSE;
    gchar *digest = g_compute_checksum_for_data(G_CHECKSUM_SHA256, (guchar *)html, length);
    gboolean ok = !strcmp(digest, fixture);
    g_free(digest);
    return ok;
}

static void print_failed(WebKitPrintOperation *op, GError *error, gpointer data)
{
    (void)op; (void)data;
    fail(error->message);
}

static void print_finished(WebKitPrintOperation *op, gpointer data)
{
    (void)data;
    /* WebKit may also emit finished after failed. A failure is terminal. */
    if (phase == FAILED) return;
    gint64 finished = g_get_real_time();
    if (phase != PRINTING || op != operation || !matching_runtime() ||
        !regular(destination) || !fresh_outputs() || link(destination, "result.pdf")) {
        fail("missing or conflicting output");
        return;
    }
    /* Publish only the real GTK output, without replacing any session file. */
    if (unlink(destination) || rmdir(scratch)) {
        fail("cannot retire private print scratch");
        return;
    }
    FILE *proof = fopen("ui-proof", "wx");
    if (!proof) {
        fail("cannot create native evidence");
        return;
    }
    int n = fprintf(proof,
        "operation=webkit_print_operation_print\nidentity=%s\npid=%d\nmode=%s\n"
        "fixtureSHA256=%s\nprinter=Print to File\nformat=pdf\npaper=A4\nmarginMm=0\n"
        "loadStartedUs=%" G_GINT64_FORMAT "\nloadFinishedUs=%" G_GINT64_FORMAT
        "\nprintSubmittedUs=%" G_GINT64_FORMAT "\nprintFinishedUs=%" G_GINT64_FORMAT "\n",
        PROBE_ID, (int)getpid(), mode, fixture, load_started, load_finished, submitted, finished);
    if (fclose(proof) || n <= 0) {
        fail("native evidence write failed");
        return;
    }
    /* seal reads /proc/<owner>/stat again. The UI and WebView must stay alive. */
    enter(PRINTED, "PRINTED", 180);
}

static void submit(void)
{
    scratch = g_build_filename(case_dir, ".print-XXXXXX", NULL);
    if (!g_mkdtemp(scratch)) {
        fail("cannot allocate print scratch");
        return;
    }
    destination = g_build_filename(scratch, "result.pdf", NULL);
    gchar *uri = g_filename_to_uri(destination, NULL, NULL);
    if (!uri) {
        fail("invalid destination URI");
        return;
    }
    operation = webkit_print_operation_new(view);
    GtkPrintSettings *settings = gtk_print_settings_new();
    gtk_print_settings_set_printer(settings, "Print to File");
    gtk_print_settings_set(settings, GTK_PRINT_SETTINGS_OUTPUT_FILE_FORMAT, "pdf");
    gtk_print_settings_set(settings, GTK_PRINT_SETTINGS_OUTPUT_URI, uri);
    webkit_print_operation_set_print_settings(operation, settings);
    GtkPageSetup *page = gtk_page_setup_new();
    GtkPaperSize *paper = gtk_paper_size_new(GTK_PAPER_NAME_A4);
    gtk_page_setup_set_paper_size(page, paper);
    gtk_page_setup_set_top_margin(page, 0, GTK_UNIT_MM);
    gtk_page_setup_set_bottom_margin(page, 0, GTK_UNIT_MM);
    gtk_page_setup_set_left_margin(page, 0, GTK_UNIT_MM);
    gtk_page_setup_set_right_margin(page, 0, GTK_UNIT_MM);
    webkit_print_operation_set_page_setup(operation, page);
    g_free(uri);
    gtk_paper_size_free(paper);
    g_object_unref(page);
    g_object_unref(settings);
    g_signal_connect(operation, "failed", G_CALLBACK(print_failed), NULL);
    g_signal_connect(operation, "finished", G_CALLBACK(print_finished), NULL);
    enter(PRINTING, "PRINTING", 45);
    submitted = g_get_real_time();
    webkit_print_operation_print(operation);
}

static void loaded(WebKitWebView *sender, WebKitLoadEvent event, gpointer data)
{
    (void)sender; (void)data;
    if (phase == FAILED) return;
    if (phase != LOADING || event == WEBKIT_LOAD_REDIRECTED) {
        fail("unexpected navigation");
        return;
    }
    if (event == WEBKIT_LOAD_FINISHED) {
        load_finished = g_get_real_time();
        enter(LOADED, "LOADED", 180);
    }
}

static gboolean load_failed(WebKitWebView *sender, WebKitLoadEvent event, const char *uri,
                            GError *error, gpointer data)
{
    (void)sender; (void)event; (void)uri; (void)data;
    fail(error->message);
    return TRUE;
}

static void terminated(WebKitWebView *sender, WebKitWebProcessTerminationReason reason, gpointer data)
{
    (void)sender; (void)reason; (void)data;
    fail("WebProcess terminated");
}

static gboolean close_requested(GtkWidget *widget, GdkEvent *event, gpointer data)
{
    (void)widget; (void)event; (void)data;
    fail("window closed before seal");
    return TRUE;
}

static gboolean control(gint fd, GIOCondition condition, gpointer data)
{
    (void)data;
    static char line[8];
    static size_t used;
    char c;
    ssize_t n = (condition & G_IO_IN) ? read(fd, &c, 1) : 0;
    if (n < 0 && errno == EINTR) return G_SOURCE_CONTINUE;
    if (n != 1 || !c || used == sizeof line - 1) {
        fail("invalid or closed control stream");
        return G_SOURCE_REMOVE;
    }
    if (c != '\n') {
        line[used++] = c;
        return G_SOURCE_CONTINUE;
    }
    line[used] = 0;
    used = 0;
    if (phase == READY && !strcmp(line, "LOAD") && regular("begin.json") &&
        absent("mapped.json") && fresh_outputs()) {
        enter(LOADING, "LOADING", 45);
        load_started = g_get_real_time();
        webkit_web_view_load_html(view, html, "https://example.invalid/");
    } else if (phase == LOADED && !strcmp(line, "PRINT") && regular("begin.json") &&
               regular("mapped.json") && fresh_outputs()) {
        submit();
    } else if (phase == PRINTED && !strcmp(line, "QUIT") && regular("result.json")) {
        phase = CLOSED;
        gtk_main_quit();
        return G_SOURCE_REMOVE;
    } else {
        fail("out-of-order command or missing admission record");
        return G_SOURCE_REMOVE;
    }
    return G_SOURCE_CONTINUE;
}

int main(int argc, char **argv)
{
    if (argc != 2 || !g_path_is_absolute(argv[1]) || !getuid() || getuid() != geteuid() ||
        g_getenv("WEBKIT_DISABLE_SANDBOX_THIS_IS_DANGEROUS") || g_getenv("LD_PRELOAD") ||
        g_getenv("LD_LIBRARY_PATH") || g_getenv("LD_AUDIT") || g_getenv("FONTCONFIG_FILE") ||
        g_getenv("FONTCONFIG_PATH") || g_getenv("FONTCONFIG_SYSROOT")) return 2;
    case_dir = g_canonicalize_filename(argv[1], NULL);
    umask(0077);
    if (!matching_runtime() || !read_case() || !gtk_init_check(NULL, NULL)) return 3;
    WebKitWebContext *context = webkit_web_context_new_ephemeral();
    webkit_web_context_set_sandbox_enabled(context, TRUE);
    if (!webkit_web_context_get_sandbox_enabled(context)) return 4;
    GtkWidget *window = gtk_window_new(GTK_WINDOW_TOPLEVEL);
    view = WEBKIT_WEB_VIEW(webkit_web_view_new_with_context(context));
    webkit_settings_set_enable_javascript(webkit_web_view_get_settings(view), FALSE);
    gtk_container_add(GTK_CONTAINER(window), GTK_WIDGET(view));
    gtk_window_set_default_size(GTK_WINDOW(window), 800, 900);
    g_signal_connect(window, "delete-event", G_CALLBACK(close_requested), NULL);
    g_signal_connect(view, "load-changed", G_CALLBACK(loaded), NULL);
    g_signal_connect(view, "load-failed", G_CALLBACK(load_failed), NULL);
    g_signal_connect(view, "web-process-terminated", G_CALLBACK(terminated), NULL);
    gtk_widget_show_all(window);
    g_unix_fd_add(STDIN_FILENO, G_IO_IN | G_IO_HUP | G_IO_ERR | G_IO_NVAL, control, NULL);
    enter(READY, "READY", 180);
    gtk_main();
    if (timer) g_source_remove(timer);
    if (operation) g_object_unref(operation);
    gtk_widget_destroy(window);
    g_object_unref(context);
    g_free(html);
    g_free(case_dir);
    g_free(mode);
    g_free(scratch);
    g_free(destination);
    return phase == CLOSED ? 0 : 1;
}
