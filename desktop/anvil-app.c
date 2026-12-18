/*
 * anvil-app: Anvil IDE in a native window (GTK 4 + WebKitGTK).
 * It starts `anvil edit` on a free local port, shows the editor, and stops
 * the server when the window closes. Build with desktop/build.sh.
 */
#include <gtk/gtk.h>
#include <webkit/webkit.h>
#include <limits.h>
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

typedef struct {
  GtkWindow *window;
  WebKitWebView *view;
  GSubprocess *server;
  GDataInputStream *out;
  gboolean loaded;
  gboolean closing;
  char *file;
} App;

/* the folder Anvil lives in: this program is <root>/bin/anvil-app */
static char *anvil_root(void) {
  const char *env = getenv("ANVIL_ROOT");
  if (env && *env) return g_strdup(env);
  char exe[PATH_MAX];
  ssize_t n = readlink("/proc/self/exe", exe, sizeof exe - 1);
  if (n <= 0) return g_strdup(".");
  exe[n] = 0;
  char *bin = g_path_get_dirname(exe);
  char *root = g_path_get_dirname(bin);
  g_free(bin);
  return root;
}

static void show_message(App *app, const char *text) {
  char *html = g_markup_printf_escaped(
      "<html><body style='background:#16181c;color:#e4e6ea;font:14px system-ui;display:flex;"
      "align-items:center;justify-content:center;height:90vh'><div style='max-width:560px'>%s</div></body></html>",
      text);
  webkit_web_view_load_html(app->view, html, NULL);
  g_free(html);
}

static void on_line(GObject *source, GAsyncResult *res, gpointer data) {
  App *app = data;
  gsize len = 0;
  GError *error = NULL;
  char *line = g_data_input_stream_read_line_finish(G_DATA_INPUT_STREAM(source), res, &len, &error);
  if (!line) {
    if (!app->loaded && !app->closing) show_message(app, "The Anvil server stopped before Anvil IDE could open. Run <code>anvil edit</code> in a terminal to see why.");
    g_clear_error(&error);
    return;
  }
  const char *at = strstr(line, "http://127.0.0.1:");
  if (at && !app->loaded) {
    char *url = g_strdup(at);
    g_strstrip(url);
    app->loaded = TRUE;
    webkit_web_view_load_uri(app->view, url);
    g_free(url);
  }
  g_free(line);
  /* keep reading so the server never blocks on a full pipe */
  g_data_input_stream_read_line_async(app->out, G_PRIORITY_DEFAULT, NULL, on_line, app);
}

static void start_server(App *app) {
  char *root = anvil_root();
  char *script = g_build_filename(root, "bin", "anvil", NULL);
  GError *error = NULL;
  GSubprocessLauncher *launcher = g_subprocess_launcher_new(G_SUBPROCESS_FLAGS_STDOUT_PIPE | G_SUBPROCESS_FLAGS_STDERR_SILENCE);
  g_subprocess_launcher_setenv(launcher, "ANVIL_NO_OPEN", "1", TRUE);
  g_subprocess_launcher_set_cwd(launcher, g_get_home_dir());
  const char *argv[] = {"node", script, "edit", app->file, NULL};
  if (!app->file) argv[3] = NULL;
  app->server = g_subprocess_launcher_spawnv(launcher, argv, &error);
  g_object_unref(launcher);
  if (!app->server) {
    char *msg = g_strdup_printf("Could not start the Anvil server: %s. Is Node.js installed?", error->message);
    show_message(app, msg);
    g_free(msg);
    g_clear_error(&error);
  } else {
    app->out = g_data_input_stream_new(g_subprocess_get_stdout_pipe(app->server));
    g_data_input_stream_read_line_async(app->out, G_PRIORITY_DEFAULT, NULL, on_line, app);
  }
  g_free(script);
  g_free(root);
}

static void stop_server(App *app) {
  if (app->server) {
    g_subprocess_send_signal(app->server, SIGTERM);
    g_clear_object(&app->server);
  }
}

/* the page agreed to close (after asking about unsaved changes, if any) */
static void on_view_close(WebKitWebView *view, gpointer data) {
  App *app = data;
  (void)view;
  app->closing = TRUE;
  stop_server(app);
  gtk_window_destroy(app->window);
}

static gboolean on_close_request(GtkWindow *window, gpointer data) {
  App *app = data;
  (void)window;
  if (app->closing || !app->loaded) {
    app->closing = TRUE;
    stop_server(app);
    return FALSE;
  }
  /* runs the page's beforeunload; WebKit asks about unsaved work, then emits "close" */
  webkit_web_view_try_close(app->view);
  return TRUE;
}

static void toggle_fullscreen(App *app) {
  if (gtk_window_is_fullscreen(app->window)) gtk_window_unfullscreen(app->window);
  else gtk_window_fullscreen(app->window);
}

/* F11, caught before the page sees it */
static gboolean on_key(GtkEventControllerKey *keys, guint keyval, guint code, GdkModifierType state, gpointer data) {
  (void)keys; (void)code; (void)state;
  if (keyval != GDK_KEY_F11) return FALSE;
  toggle_fullscreen(data);
  return TRUE;
}

/* the page's Layout menu asks for full screen through window.webkit.messageHandlers.anvil */
static void on_page_message(WebKitUserContentManager *manager, JSCValue *value, gpointer data) {
  (void)manager;
  char *text = jsc_value_to_string(value);
  if (g_strcmp0(text, "fullscreen") == 0) toggle_fullscreen(data);
  g_free(text);
}

static void on_activate(GtkApplication *gtk_app, gpointer data) {
  App *app = data;
  if (app->window) {
    gtk_window_present(app->window);
    return;
  }
  app->window = GTK_WINDOW(gtk_application_window_new(gtk_app));
  gtk_window_set_title(app->window, "Anvil IDE");
  gtk_window_set_default_size(app->window, 1360, 860);
  gtk_window_set_icon_name(app->window, "anvil");
  app->view = WEBKIT_WEB_VIEW(webkit_web_view_new());
  WebKitSettings *settings = webkit_web_view_get_settings(app->view);
  webkit_settings_set_enable_developer_extras(settings, FALSE);
  webkit_settings_set_enable_back_forward_navigation_gestures(settings, FALSE);
  GdkRGBA bg = {0.086, 0.094, 0.110, 1.0};
  webkit_web_view_set_background_color(app->view, &bg);
  gtk_window_set_child(app->window, GTK_WIDGET(app->view));
  GtkEventController *keys = gtk_event_controller_key_new();
  gtk_event_controller_set_propagation_phase(keys, GTK_PHASE_CAPTURE);
  g_signal_connect(keys, "key-pressed", G_CALLBACK(on_key), app);
  gtk_widget_add_controller(GTK_WIDGET(app->window), keys);
  WebKitUserContentManager *content = webkit_web_view_get_user_content_manager(app->view);
  webkit_user_content_manager_register_script_message_handler(content, "anvil", NULL);
  g_signal_connect(content, "script-message-received::anvil", G_CALLBACK(on_page_message), app);
  g_signal_connect(app->view, "close", G_CALLBACK(on_view_close), app);
  g_signal_connect(app->window, "close-request", G_CALLBACK(on_close_request), app);
  show_message(app, "Starting Anvil IDE…");
  start_server(app);
  gtk_window_present(app->window);
}

static void on_open(GtkApplication *gtk_app, GFile **files, int n, const char *hint, gpointer data) {
  App *app = data;
  (void)hint;
  if (n > 0 && !app->file) app->file = g_file_get_path(files[0]);
  on_activate(gtk_app, app);
}

int main(int argc, char **argv) {
  App app = {0};
  /* the DMA-BUF renderer shows a blank window on some GPU and compositor setups */
  setenv("WEBKIT_DISABLE_DMABUF_RENDERER", "1", 0);
  GtkApplication *gtk_app = gtk_application_new("dev.anvil.Editor", G_APPLICATION_HANDLES_OPEN | G_APPLICATION_NON_UNIQUE);
  g_signal_connect(gtk_app, "activate", G_CALLBACK(on_activate), &app);
  g_signal_connect(gtk_app, "open", G_CALLBACK(on_open), &app);
  int status = g_application_run(G_APPLICATION(gtk_app), argc, argv);
  stop_server(&app);
  g_free(app.file);
  g_object_unref(gtk_app);
  return status;
}
