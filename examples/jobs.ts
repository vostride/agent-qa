import { DatabaseSync } from 'node:sqlite'
import type { ExtensionAPI } from '@vostride/sdk'

export default function (vostride: ExtensionAPI) {
  vostride.registerStep('remind', {
    description: 'Runs the nightly job that sends reminders, as if it were a certain day.',
    parameters: { day: 'The day, such as 2027-01-15' },
    execute: ({ day }, { app }) => app.exec('node', 'jobs/remind.mjs', '--day', day),
  })

  vostride.registerReading('reminders', {
    description: 'Every reminder that the shop has noted for a customer, the oldest first.',
    parameters: { customer: 'The name of the customer' },
    execute({ customer }, { app }) {
      using shop = new DatabaseSync(`${app.data}/shop.db`, { readOnly: true, timeout: 5000 })
      if (!shop.prepare('SELECT 1 FROM customers WHERE name = ?').get(customer)) throw new Error(`There is no customer “${customer}”`)
      return shop.prepare('SELECT day AS Day, amount AS Amount FROM reminders WHERE customer = ? ORDER BY id').all(customer)
    },
  })
}
