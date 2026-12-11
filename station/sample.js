const sku = [
  { id: 'LIST-1', label: '合成样本 / 彩妆盒', units: 2, grams: 600, regime: 'rebate', handling: 'general' },
  { id: 'LIST-2', label: '合成样本 / 合并包装', units: 1, grams: 900, regime: 'standard', handling: 'general' }
];

export function demoData() {
  return { seal: 'SEAL-1', items: sku.map(item => ({ ...item })) };
}

export function seed(ledger, count = 32) {
  if (ledger.epoch()) return;
  for (let index = 1; index <= count; index++) {
    const suffix = String(index).padStart(3, '0');
    const data = demoData();
    data.seal = 'SEAL-' + suffix;
    if (index % 7 === 0) data.items[1].handling = 'controlled';
    ledger.execute({
      request: 'SEED-' + suffix,
      parcel: 'BOX-' + suffix,
      version: 0,
      role: 'warehouse',
      action: 'register',
      data
    });
  }
}
