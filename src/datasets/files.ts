import { join } from 'node:path'

type Kind = 'dataset.sql' | 'recipe.yml' | 'mapping.yml' | 'extract.yml' | 'load.yml'

/** Where a project keeps each file of a named dataset, relative to the project folder. */
export const datasetFile = (dataset: string, kind: Kind) => join('datasets', dataset, `${dataset}.${kind}`)
