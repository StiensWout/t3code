import JSZip from "jszip";
import { expect, it } from "vite-plus/test";

import { openDocument } from "./extendedDocumentPreview";

it.each([
  { visibility: "collapse", count: 1 },
  { visibility: "filter", count: 51 },
])("skips oversized $visibility columns", async ({ visibility, count }) => {
  const archive = new JSZip().file(
    "content.xml",
    `<office:document-content xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" xmlns:table="urn:oasis:names:tc:opendocument:xmlns:table:1.0" xmlns:text="urn:oasis:names:tc:opendocument:xmlns:text:1.0">
      <office:body><office:spreadsheet><table:table table:name="Inventory">
        <table:table-column table:visibility="${visibility}" table:number-columns-repeated="${count}"/>
        <table:table-column/>
        <table:table-row>
          <table:table-cell office:value-type="string" table:number-columns-repeated="${count}"><text:p>${"notes ".repeat(1700)}</text:p></table:table-cell>
          <table:table-cell office:value-type="string"><text:p>In stock</text:p></table:table-cell>
        </table:table-row>
      </table:table></office:spreadsheet></office:body>
    </office:document-content>`,
  );
  const [preview] = await Promise.allSettled([openDocument(archive, "ods")]);
  expect(preview, "Expected the ODS preview to show the visible cell").toMatchObject({
    status: "fulfilled",
    value: {
      type: "ods",
      sheets: [{ rows: [["In stock"]], truncated: false }],
    },
  });
  expect(preview).toHaveProperty("value.sheets.0.columnIndexes.0", count);
});
