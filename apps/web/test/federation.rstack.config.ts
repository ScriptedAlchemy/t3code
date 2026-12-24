import { define } from "rstack";

import { providerFederationProject } from "./federationProjects";

define.test({ projects: [providerFederationProject] });
