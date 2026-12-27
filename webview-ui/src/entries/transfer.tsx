import { render } from 'solid-js/web';
import '../styles/theme.css';
import '../styles/grid.css';
import { TransferDialog } from '../views/TransferDialog.js';

const root = document.getElementById('app');
if (root) {
  render(() => <TransferDialog />, root);
}
