/* Test infrastructure only: this does not exercise WebKit or Milkup. */
#include <gtk/gtk.h>
#include <cairo-pdf.h>
#include <pango/pangocairo.h>
#include <stdio.h>

int main(int argc, char **argv) {
    if (argc != 2 || !gtk_init_check(&argc, &argv)) return 2;
    if (!gdk_display_get_default() || !gdk_get_default_root_window()) return 3;
    cairo_surface_t *pdf = cairo_pdf_surface_create(argv[1], 595.28, 841.89);
    cairo_t *cr = cairo_create(pdf);
    PangoLayout *layout = pango_cairo_create_layout(cr);
    PangoFontDescription *description = pango_font_description_from_string("Noto Sans CJK SC 14");
    pango_layout_set_font_description(layout, description);
    pango_layout_set_text(layout, "签名验收：普通账户可复制中文", -1);
    PangoLayoutIter *iter = pango_layout_get_iter(layout);
    gboolean all_noto = TRUE, saw_run = FALSE;
    do {
        PangoLayoutRun *run = pango_layout_iter_get_run_readonly(iter);
        if (run) {
            saw_run = TRUE;
            PangoFontDescription *font = pango_font_describe(run->item->analysis.font);
            const char *family = pango_font_description_get_family(font);
            all_noto = all_noto && family && g_str_has_prefix(family, "Noto Sans CJK SC");
            pango_font_description_free(font);
        }
    } while (pango_layout_iter_next_run(iter));
    pango_layout_iter_free(iter);
    cairo_move_to(cr, 36, 36);
    cairo_tag_begin(cr, CAIRO_TAG_LINK, "uri='https://example.invalid/milkup-qa-fixture'");
    pango_cairo_show_layout(cr, layout);
    cairo_tag_end(cr, CAIRO_TAG_LINK);
    cairo_show_page(cr);
    g_object_unref(layout);
    pango_font_description_free(description);
    cairo_status_t status = cairo_status(cr);
    cairo_destroy(cr);
    cairo_surface_finish(pdf);
    cairo_status_t surface_status = cairo_surface_status(pdf);
    cairo_surface_destroy(pdf);
    if (!saw_run || !all_noto || status != CAIRO_STATUS_SUCCESS ||
        surface_status != CAIRO_STATUS_SUCCESS) return 5;
    puts("QA_TOOLCHAIN_CJK_FONT_AND_URI_FIXTURE_EMITTED_NOT_WEBKIT");
    return 0;
}
