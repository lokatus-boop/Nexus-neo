// Autoría y aviso legal. Se muestran en «Acerca de», en el primer arranque y en el instalador.

export const AUTHOR = 'Luismi Sanz';
export const REPO_URL = 'https://github.com/lokatus-boop/nexus-neo';

/** Cambia este número si se modifica el aviso: se volverá a pedir su aceptación. */
export const DISCLAIMER_VERSION = 2;

export const DISCLAIMER_TITLE = 'Aviso legal y condiciones de uso';

export const DISCLAIMER: string[] = [
  'Nexus Neo se proporciona «tal cual», sin garantías de ningún tipo, expresas o implícitas, incluidas las de comerciabilidad, idoneidad para un fin concreto y ausencia de infracción.',
  'El uso de este software es responsabilidad exclusiva del usuario. En ningún caso el autor será responsable de daños, pérdidas de datos, interrupciones de servicio, incidentes de seguridad ni de cualquier otro perjuicio derivado de su uso o de la imposibilidad de usarlo.',
  'Úsalo sólo con equipos, redes y servicios para los que tengas autorización. Eres responsable de cumplir la legislación aplicable y las políticas de tu organización, y de custodiar tus credenciales, claves y copias de seguridad.',
  'Nexus Neo es un proyecto independiente y no está afiliado, patrocinado ni respaldado por ningún otro producto o empresa citados en su documentación.',
];

/**
 * Componentes de terceros empaquetados en los instaladores. Se muestran en «Acerca de» y en el
 * aviso del instalador de Windows (que exige aceptar build/licencia.txt, generado por legal.mjs).
 */
export const THIRD_PARTY: string[] = [
  'El build de Windows incluye VcXsrv 21.1.16.1 (https://github.com/marchaesen/vcxsrv), un servidor X para Windows licenciado bajo la GNU GPL v3. Nexus Neo lo ejecuta como proceso separado únicamente cuando no hay ningún servidor X disponible y lo detiene al cerrar la aplicación; al ser una mera agregación (no enlaza ni deriva de él), la licencia MIT de Nexus Neo no se ve afectada. El texto completo de la GPL v3 y la referencia al código fuente se incluyen en la carpeta «xc» junto al programa.',
];
