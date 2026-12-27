import { render } from 'solid-js/web';
import '../styles/theme.css';
import { ConnectionForm } from '../views/ConnectionForm.js';

const root = document.getElementById('app');
if (root) {
  render(() => <ConnectionForm />, root);
}
