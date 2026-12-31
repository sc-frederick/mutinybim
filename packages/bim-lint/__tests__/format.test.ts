/** @jest-environment node */
import { clip } from "../src/rules/format";

/** 120 characters, so each case below is cut near the 160 a finding gets. */
const LEAD = "Duct over the corridor ".repeat(6).slice(0, 119) + " ";

it.each([
  ["Raise it at least 9'-10 1/8\" there", 23, "Raise it at least…"],
  ["Top is 2 800 mm above the floor", 9, "Top is…"],
  ["Duct SA is 120 mm over", 15, "Duct SA is…"],
  ["Tray is close (clearance 0'-1\")", 27, "Tray is close (clearance…"],
  ["Size 300x200 mm duct", 15, "Size…"],
  ["Gap L=2 800 mm high", 8, "Gap…"],
  ["Door (1 200 mm..2 800 mm vs 2 500 mm wall)", 21, "Door…"],
  ["Duct 2 800x1200 mm there", 9, "Duct…"],
  ["Beam 5 1/8x12 there", 10, "Beam…"],
  ["Post 3 1/2\"x3 1/2\" there", 17, "Post…"],
  ["Raise it 9'-10  1/8\" there", 19, "Raise it…"],
  ["Panel 12-way-120V there", 16, "Panel…"],
  ["Room 101 3D view", 9, "Room 101…"],
  ["Tray is close (clearance 0'-1\") there", 31, "Tray is close (clearance 0'-1\"…"],
  ["Only RTU-1 1,000 CFM; only RTU-2 1,000 CFM", 36, "Only RTU-1 1,000 CFM; only RTU-2…"],
  ["Served by RTU-12 there", 16, "Served by…"],
  ["Overlaps HSS6X6X1/4 column", 23, "Overlaps HSS6X6X1/4 co…"],
  ["Overlaps HSS6X6X1/4 column", 18, "Overlaps…"],
  ["On sheets A-101, A-102, 103 and more", 26, "On sheets A-101, A-102,…"],
  ["Stops 0'-5 1/4\" short of the beam", 20, "Stops 0'-5 1/4\" sho…"],
  ["The opening is measured as 12-sided here", 32, "The opening is measured as 12-s…"],
  ["The opening is measured as 12-sided here", 29, "The opening is measured as…"],
  ["Tray is close to the duct here", 27, "Tray is close to the duct…"],
  ["Gap 0'-1\"", 9, "Gap 0'-1\""],
])("shortens %j to %i characters without splitting a number", (text, max, short) => {
  expect(clip(LEAD + text, LEAD.length + max)).toBe(LEAD + short);
});

it("cuts a name label, a leading number and text without spaces where it always did", () => {
  expect(clip("MDP-1 to LP-2A-EAST-WING-LEVEL-2", 30)).toBe("MDP-1 to LP-2A-EAST-WING-LEVE…");
  expect(clip("North wing corridor outlets A1-EAST", 34)).toBe("North wing corridor outlets A1-EA…");
  expect(clip("123456789 mm", 6)).toBe("12345…");
  expect(clip(`间距 ${"为一百二十毫米间距".repeat(20)}120毫米`)).toHaveLength(160);
});
