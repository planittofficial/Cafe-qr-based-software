const test = require("node:test");
const assert = require("node:assert/strict");

const Cafe = require("../models/Cafe");
const MenuItem = require("../models/MenuItem");
const Table = require("../models/Table");
const Order = require("../models/Order");
const orderController = require("../controllers/orderController");

test("shiftTableOrders transfers active orders to a free table and blocks occupied target tables", async () => {
  const originalTableFindOne = Table.findOne;
  const originalTableFindOneAndUpdate = Table.findOneAndUpdate;
  const originalOrderFindOne = Order.findOne;
  const originalOrderFind = Order.find;
  const originalOrderUpdateMany = Order.updateMany;
  const originalOrderExists = Order.exists;

  const cafeId = "65f1a2b3c4d5e6f7a8b9c0d1";
  const tableStatusUpdates = [];
  let targetConflictOrder = null;
  let movedTableNumber = 1;

  Table.findOne = (query) => {
    const num = Number(query?.tableNumber || 0);
    const doc = { _id: `t${num}`, tableNumber: num, isActive: true, status: num === 1 ? "reserved" : "free", sessionResetAt: new Date(0) };
    return {
      select: () => ({ lean: async () => doc }),
      lean: async () => doc,
    };
  };
  Table.findOneAndUpdate = async (filter, update) => {
    tableStatusUpdates.push({ tableNumber: filter.tableNumber, status: update.$set.status });
    return null;
  };
  Order.findOne = (query) => ({
    sort: async () => (Number(query.tableNumber) === 3 ? targetConflictOrder : null),
  });
  Order.find = () => ({
    select: () => ({
      lean: async () => [{ _id: "ord1" }],
    }),
    sort: () => ({
      lean: async () => [{ _id: "ord1", cafeId, tableNumber: movedTableNumber, status: "accepted", items: [] }],
    }),
  });
  Order.updateMany = async (_filter, upd) => {
    movedTableNumber = upd.$set.tableNumber;
    return { modifiedCount: 1 };
  };
  Order.exists = async (query) => (Number(query.tableNumber) === movedTableNumber ? { _id: "ord1" } : null);

  try {
    const makeRes = () => {
      const out = { statusCode: 200, body: null };
      const res = {
        status(code) {
          out.statusCode = code;
          return res;
        },
        json(payload) {
          out.body = payload;
          return out;
        },
      };
      return { res, out };
    };

    // Conflict when target table is reserved
    targetConflictOrder = { _id: "ord-existing", customerName: "Busy" };
    const conflictCall = makeRes();
    await orderController.shiftTableOrders(
      { user: { role: "kitchen", cafeId }, body: { fromTableNumber: 1, toTableNumber: 3 } },
      conflictCall.res
    );
    assert.equal(conflictCall.out.statusCode, 409);

    // Clean shift from Table 1 to Table 3
    targetConflictOrder = null;
    const okCall = makeRes();
    await orderController.shiftTableOrders(
      { user: { role: "kitchen", cafeId }, body: { fromTableNumber: 1, toTableNumber: 3 } },
      okCall.res
    );
    assert.equal(okCall.out.statusCode, 200);
    assert.equal(okCall.out.body.fromTableNumber, 1);
    assert.equal(okCall.out.body.toTableNumber, 3);
    assert.equal(okCall.out.body.movedCount, 1);
    assert.deepEqual(tableStatusUpdates, [
      { tableNumber: 1, status: "free" },
      { tableNumber: 3, status: "reserved" },
    ]);
  } finally {
    Table.findOne = originalTableFindOne;
    Table.findOneAndUpdate = originalTableFindOneAndUpdate;
    Order.findOne = originalOrderFindOne;
    Order.find = originalOrderFind;
    Order.updateMany = originalOrderUpdateMany;
    Order.exists = originalOrderExists;
  }
});

test("updateOrder recalculates bill totals when an item is removed", async () => {
  const originalCafeFindById = Cafe.findById;
  const originalMenuItemFind = MenuItem.find;
  const originalOrderFindById = Order.findById;
  const originalOrderFindByIdAndUpdate = Order.findByIdAndUpdate;
  const originalTableFindOne = Table.findOne;
  const originalTableFindOneAndUpdate = Table.findOneAndUpdate;
  const originalOrderExists = Order.exists;

  const cafeId = "65f1a2b3c4d5e6f7a8b9c0d1";
  const frappeId = "65f1a2b3c4d5e6f7a8b9c0d2";
  const hazelnutId = "65f1a2b3c4d5e6f7a8b9c0d3";

  Cafe.findById = () => ({
    lean: async () => ({
      _id: cafeId,
      taxPercent: 0,
      discountType: "none",
      discountValue: 0,
      cigaretteCategories: [],
    }),
  });
  MenuItem.find = () => ({
    select: () => ({
      lean: async () => [
        { _id: frappeId, name: "Classic Frappe", price: 99, isAvailable: true, category: "Beverages" },
      ],
    }),
  });
  Order.findById = async () => ({
    _id: "ord-remove-item",
    cafeId,
    tableNumber: 1,
    orderType: "food",
    status: "accepted",
    items: [
      { menuItemId: frappeId, name: "Classic Frappe", price: 99, qty: 1 },
      { menuItemId: hazelnutId, name: "Amazing Hazelnut", price: 119, qty: 1 },
    ],
  });
  let savedUpdate = null;
  Order.findByIdAndUpdate = async (id, update) => {
    savedUpdate = update;
    return { _id: id, cafeId, tableNumber: 1, status: "accepted", ...update };
  };
  Table.findOne = () => ({
    select: () => ({ lean: async () => ({ _id: "t1", tableNumber: 1, sessionResetAt: new Date(0) }) }),
  });
  Table.findOneAndUpdate = async () => null;
  Order.exists = async () => ({ _id: "ord-remove-item" });

  try {
    let body = null;
    await orderController.updateOrder(
      {
        user: { role: "kitchen", cafeId },
        params: { id: "ord-remove-item" },
        body: { items: [{ menuItemId: frappeId, qty: 1 }] },
      },
      {
        status() {
          return this;
        },
        json(payload) {
          body = payload;
          return payload;
        },
      }
    );

    assert.equal(savedUpdate.items.length, 1);
    assert.equal(savedUpdate.items[0].name, "Classic Frappe");
    assert.equal(savedUpdate.subtotalAmount, 99);
    assert.equal(savedUpdate.totalAmount, 99);
    assert.equal(body.totalAmount, 99);
  } finally {
    Cafe.findById = originalCafeFindById;
    MenuItem.find = originalMenuItemFind;
    Order.findById = originalOrderFindById;
    Order.findByIdAndUpdate = originalOrderFindByIdAndUpdate;
    Table.findOne = originalTableFindOne;
    Table.findOneAndUpdate = originalTableFindOneAndUpdate;
    Order.exists = originalOrderExists;
  }
});
